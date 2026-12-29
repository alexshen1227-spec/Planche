import { SetEffort } from '../components/SetEffort'
import { Button } from '../components/ds'
import { WorkoutWriter } from '../components/WorkoutWriter'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useInertBackground } from '../components/gym/GymPlayer'
import { LAYER } from '../components/layers'
import { skillHoldSecOf } from '../lib/progressTotals'
import {
  countedNote,
  creditedWhileHolding,
  FIRST_HOLD_HEADING,
  FIRST_HOLD_NOTE,
  holdTotalCaption,
  offerWalkMeasure,
  ratedSetLabel,
  splitRecords,
  stopAllowanceFor,
  summaryLastSet,
} from '../lib/sessionSummary'
import { adaptiveTarget, setToSetCeiling } from '../lib/workingTarget'
import type {
  Block,
  CheckIn,
  EndReason,
  Exercise,
  FormCheck,
  Section,
  Session,
  SessionEvents,
  SetLog,
  SetTiming,
  Workout,
  WorkoutRequest,
} from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { describeBlock, describeTarget, finalizeWorkout, primaryTargetBlock, isPainSafe, withRequestKit } from '../data/workouts'
import { skillWorkoutKit, skillWorkoutSurface } from '../lib/plan/trainingPlace'
import { rebaseSurfaceHolds } from '../lib/skillSurface'
import { debriefSession, type CoachDecision } from '../lib/coach'
import { ACHIEVEMENT_BY_ID } from '../data/achievements'
import { newId, useStore } from '../lib/store'
import { applySession } from '../lib/engine'
import { sfx, speak, buzz } from '../lib/audio'
import { confetti } from '../lib/confetti'
import { useWakeLock } from '../lib/wakeLock'
import { clearDraft, loadDraft, restoredAttemptReport, restoredSessionSetup, saveDraft, type SessionDraft } from '../lib/draft'
import { countsSkillDay, plannedMainRounds, remainingSkillWork, resumableBlock, skillPlanVersion } from '../lib/skillSession'
import { isMaximumRound } from '../lib/resumeSkillWorkout'
import { conservative } from '../lib/gym/draft'
import { endTheDay, NEXT_BLOCK_HOURS, rememberNextBlock } from '../lib/plan/nextBlock'
import { useFormRecorder, type RecorderStatus } from '../lib/recorder'
import { saveClip } from '../lib/clips'
import { isFilmable, warmDetector } from '../lib/poseForm'
import { pushToast } from '../lib/toast'
import { fmtClock, fmtHold } from '../lib/time'
import { painReportedIn, unilateralPractice } from '../lib/signals'
import {
  creditedHoldSeconds,
  callMarksCompliance,
  calledAtTargetAfterCorrection,
  holdCues,
  isMainProgressionHold,
  PROGRESSION_STOP_LATENCY_SEC,
  stoppedAtTargetCall,
  leadInSecondsFor,
  stopLatencySecondsFor,
  stopSetupCredits,
} from '../lib/sessionTiming'
import { defaultSurface, surfaceLabel, TRAINING_SURFACES } from '../data/equipment'
import { isRecordSet, lastAssistedPractice, recordForSurface, sideRecord } from '../lib/records'
import { demoSearchUrl, movementVideo, youtubeId } from '../lib/video'
import { MovementDemo } from '../components/MovementDemo'
import { Icon } from '../components/Icon'
import { BadgeGlyph } from '../components/ds/BadgeGlyph'
import { Figure } from '../components/Figure'
import { ShareProgress } from '../components/ShareProgress'
import { MainTarget, ProgressRing, Modal } from '../components/ui'
import { WalkBackCalibrator } from '../components/WalkBackCalibrator'
import { FramingCheck } from '../components/FramingCheck'
import {
  FormCheckRow,
  mergeHumanReview,
  mergeModelReading,
  type HumanReview,
  type ModelReading,
} from '../components/FormCheckRow'
import { CheckInForm, type CheckInContext } from '../components/CheckInForm'
import { AttemptEnd, JointReportFields, JointReportNotice, type AttemptSymptom } from '../components/AttemptEnd'
import { SetupRow } from '../components/SetupRow'
import {
  countedClipWindow,
  endedForNonCapacityReason,
  humanRating,
  readingFitsWindow,
  athleteConfirmed,
  setNeedsProgressionFormEvidence,
  unseenVariantCriteria,
} from '../lib/progression'
import { adjustsSetToSet, adviseNextHold, adviseNextReps, type NextSetAdvice, type SetOutcome } from '../lib/autoregulate'
import { useLiveElbowCue } from '../components/useLiveElbowCue'
import { POSE_PROFILES, withLockout, currentLockoutDeg, postureOf, type Posture } from '../lib/poseForm'
import { isCameraFreePracticeSet, isReviewOnly } from '../lib/progression'
import { repSetsToReview, rungInPlay, rungOutcome, rungsOpenedBy, withRepCount } from '../lib/repLadder'
import { RepReviewRow } from '../components/RepReviewRow'
import { ClipPlayer } from '../components/ClipPlayer'
import { pullReplayFrame } from '../lib/skillRoutine'
import { rolesTrained } from '../lib/lineup'
import {
  assistAppliesTo,
  currentStepForExercise,
  isSkillHold,
  isSurfaceAware,
  sessionSkillSteps,
  skillView,
  trackedSkills,
} from '../lib/skills'
import { SKILLS, skillOfExercise, type RepRung } from '../data/skills'
import { stepForKeyExercise } from '../data/progressions'
import type { SkillId, StepId } from '../types'

export type { CheckInContext } from '../components/CheckInForm'

type Phase = 'intro' | 'ready' | 'lead' | 'hold' | 'reps' | 'rest' | 'summary' | 'celebrate'

const SECTION_LABEL: Record<Section, string> = {
  warmup: 'Warm-up',
  main: 'Main work',
  strength: 'Strength',
  core: 'Core',
  cooldown: 'Cooldown',
}

/**
 * What a strength block is for, said beside it. The section alone called the
 * push-up version, the pressing accessory and the leans all "Strength", which
 * hid the structure every session now follows.
 */
const ROLE_LABEL: Partial<Record<NonNullable<Block['role']>, string>> = {
  attempt: 'Unlock attempt',
  bridge: 'Next shape',
  backoff: 'Back-off hold',
  assisted: 'Assisted shape',
  balance: 'Balance',
  press: 'Push-up version',
  pressing: 'Pressing',
  'straight-arm': 'Straight-arm',
}

function blockLabel(block: Block): string | undefined {
  if (block.section === 'warmup' || block.section === 'cooldown') return undefined
  // A re-test is an attempt at the bar, but "Unlock attempt" over a 5s target
  // promised a step the athlete was nowhere near.
  if (block.retest) return 'Max clean hold'
  if (!block.role) return undefined
  // The planche's names for its strength blocks are its own: a pull-up is not
  // a "push-up version", and a hang is not "straight-arm" in the lean's sense.
  const skill = block.skill ?? skillOfExercise(block.exerciseId)
  if (skill && skill !== 'planche') {
    const words = SKILLS[skill].words
    const strength = `${words.strength.charAt(0).toUpperCase()}${words.strength.slice(1)}`
    if (block.role === 'press') return `Moving version · ${words.strength}`
    if (block.role === 'pressing') return strength
    if (block.role === 'straight-arm') return 'Support work'
  }
  return ROLE_LABEL[block.role]
}

const round1 = (n: number) => Math.round(n * 10) / 10

/** What each place in a mixed session's line-up is called. */
const LINEUP_ROLE_LABEL = {
  lead: 'Leads',
  partner: 'Second',
  maintenance: 'Kept ticking over',
  practice: 'Balance practice',
} as const

/** What the athlete can do about a camera that is not live, by cause. */
const CAMERA_FAILURE: Partial<Record<RecorderStatus, string>> = {
  denied:
    'Camera permission was refused. Allow it in this site’s browser settings to film — or train without filming.',
  unavailable: 'No usable camera was found, or it stopped. Try again, or train without filming.',
  busy: 'The camera is in use by another app or could not start. Close other camera apps and try again — or train without filming.',
  unsupported: 'This browser cannot record video here. Your sets still log normally.',
}

/** Holds where a remembered setup (assistance) is worth asking about. */
const assistApplies = assistAppliesTo

/** How each posture is filmed: what goes in the box, and which way the phone sits. */
const FILMING: Record<Posture, { box: string; turn: 'landscape' | 'portrait'; turnWhy: string; intro: string }> = {
  support: {
    box: 'Side-on · whole body and both hands inside the box · phone level.',
    turn: 'landscape',
    turnWhy: 'This is a wide shape, and an upright frame cuts off your hands or your feet.',
    intro: 'Put the phone directly beside you.',
  },
  hang: {
    box: 'Side-on · whole body and your hands on the bar inside the box · phone level with your chest.',
    turn: 'landscape',
    turnWhy: 'A lever is a wide shape, and an upright frame cuts off your hands or your feet.',
    intro: 'Put the phone directly beside the bar, about chest height.',
  },
  inverted: {
    box: 'Side-on · hands and toes both inside the box · phone upright, low and level.',
    turn: 'portrait',
    turnWhy: 'A handstand is a tall shape, and a phone on its side cuts off your hands or your feet.',
    intro: 'Put the phone directly beside you, low, standing upright.',
  },
  flag: {
    box: 'Front-on · facing your chest · both hands and both feet inside the box · phone level.',
    turn: 'landscape',
    turnWhy: 'A flag is a wide shape, and an upright frame cuts off your hands or your feet.',
    intro: 'Put the phone square in front of the pole, facing your chest.',
  },
}

/** The posture a movement is judged in — a support hold when it has no camera profile. */
function postureFor(exerciseId: string | undefined): Posture {
  const profile = exerciseId ? POSE_PROFILES[exerciseId] : undefined
  return profile ? postureOf(profile) : 'support'
}

/**
 * How a rung's rep set is filmed. Nothing is measured from it — the replay is
 * for the athlete — so the only question is the shape it makes in the picture.
 */
const REP_FILMING: Record<RepRung['frame'], { box: string; turn: 'landscape' | 'portrait'; turnWhy: string; posture: Posture }> = {
  wide: {
    box: 'Side-on · your whole body and both hands inside the box for every rep.',
    turn: 'landscape',
    turnWhy: 'This is a wide shape, and an upright frame cuts off your hands or your feet.',
    posture: 'support',
  },
  tall: {
    box: 'Side-on · hands and toes inside the box from the top of the rep to the bottom.',
    turn: 'portrait',
    turnWhy: 'The rep starts tall, and a phone on its side cuts off your hands or your feet.',
    posture: 'inverted',
  },
}

/** The step whose pictogram shows this movement, when one does. */
const FIGURE_FOR: Record<string, StepId> = {
  'planche-lean': 'lean',
  'ppp-hold': 'foundations',
  'one-leg-lean': 'lean',
  'band-straddle-planche': 'straddle',
  'band-front-lever': 'fl-full',
  'wall-handstand': 'hs-wall',
}
function figureFor(exerciseId: string): StepId | undefined {
  return FIGURE_FOR[exerciseId] ?? stepForKeyExercise(exerciseId)?.id
}

interface LogExtra {
  raw?: number
  timing?: SetTiming
  at?: number
  /** Actual setup countdown used; null when unknowable (a restored attempt). */
  leadInSec?: number | null
  recordingOffsetSec?: number
  /** Stopped at its target call (`stoppedAtTargetCall`). */
  calledAtTarget?: boolean
}

/**
 * A hold ring that leaves the Stop button on screen.
 *
 * The fixed 290px ring pushed Stop below the fold on a short phone held
 * sideways — the one control that has to be reachable without scrolling while
 * someone is climbing out of a planche.
 */
function useRingSize(max: number, min = 168): number {
  const measure = useCallback(
    () =>
      typeof window === 'undefined'
        ? max
        : Math.round(Math.max(min, Math.min(max, window.innerWidth - 56, window.innerHeight - 300))),
    [max, min],
  )
  const [size, setSize] = useState(measure)
  useEffect(() => {
    const onResize = () => setSize(measure())
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [measure])
  return size
}

/** How a logged value was arrived at, when it is not a plain stopwatch reading. */
/** The clip interval a hold was timed from, when it was. */
function videoIntervalOf(log: SetLog): { startSec: number; endSec: number } | undefined {
  const t = log.timing
  return t?.method === 'video' && t.videoStartSec !== undefined && t.videoEndSec !== undefined
    ? { startSec: t.videoStartSec, endSec: t.videoEndSec }
    : undefined
}

const WALK_OFFER_KEY = 'planchelab.offer.measure-walk'
/** The measurement is offered in a session summary once per device; after that it lives in Settings. */
function walkOfferSeen(): boolean {
  try {
    return localStorage.getItem(WALK_OFFER_KEY) === '1'
  } catch {
    return false
  }
}
function markWalkOffered(): void {
  try {
    localStorage.setItem(WALK_OFFER_KEY, '1')
  } catch {
    // Offered again next time; harmless.
  }
}

function timingNote(log: SetLog, walkBackSec?: number): string | null {
  if (log.kind !== 'hold') return null
  if (log.timing?.method === 'video') {
    return log.raw !== undefined ? `(timed from the video · the timer read ${log.raw.toFixed(1)}s)` : '(timed from the video)'
  }
  if (log.timing?.method === 'edited') {
    return log.raw !== undefined ? `(edited · the timer read ${log.raw.toFixed(1)}s)` : '(edited by hand)'
  }
  if (log.timing?.method === 'interrupted') {
    return log.raw !== undefined ? `(interrupted at ${log.raw.toFixed(1)}s on the timer)` : '(interrupted)'
  }
  // Both numbers and why: the timer's reading beside what counted, and which allowance came off.
  return countedNote(log, walkBackSec)
}

interface SessionPlayerProps {
  workout: Workout
  onExit: (savedSessionId?: string, lifts?: WorkoutRequest['gymAfter']) => void
  /** Open the saved session in History. */
  onViewSession?: (sessionId: string) => void
  onViewPractice?: (skill: SkillId) => void
  resumeFrom?: SessionDraft | null
  askCheckIn?: boolean
  checkInContext?: CheckInContext
  onCheckInAnswered?: (c: CheckIn) => void
}

const editable = () => true
const restoredId = (d: SessionDraft) => d.sessionId ?? `skill-${d.startedAt || d.savedAt}`

export function SkillWorkoutGate(props: SessionPlayerProps) {
  const { getState } = useStore()
  const open = () => {
    const state = getState()
    const latest = loadDraft(Date.now(), state.epoch)
    if (!latest) return props.resumeFrom ? null : { draft: null, workout: null }
    const id = restoredId(latest)
    if (state.deletedSessionIds?.includes(id) || state.sessions.some((s) => s.id === id)) {
      clearDraft()
      return null
    }
    const workout = props.workout.request?.gymAfter && !latest.workout.request?.gymAfter ?
      { ...latest.workout, request: { ...props.workout.request, ...latest.workout.request } } : latest.workout
    return { draft: latest, workout }
  }
  return <WorkoutWriter ownerKey="planchelab.skillWriter" restoring={Boolean(props.resumeFrom)} load={open} onClose={props.onExit}>
    {({ draft, workout }, owns) => <SessionPlayer {...props} workout={workout ?? props.workout}
      resumeFrom={draft} canEdit={owns} />}
  </WorkoutWriter>
}

export function SessionPlayer({
  workout: supplied, onExit, resumeFrom, askCheckIn = false, checkInContext, onCheckInAnswered, onViewSession, onViewPractice, canEdit = editable,
}: SessionPlayerProps & { canEdit?: () => boolean }) {
  const { state, dispatch, persist, getState } = useStore()
  const [openedAt] = useState(() => resumeFrom?.startedAt || Date.now())
  const [checkIn, setCheckIn] = useState<CheckIn | null>(resumeFrom?.checkIn ?? null)
  const [supportChoice, chooseSupport] = useState(() => ({
    surface: resumeFrom?.surface ?? resumeFrom?.logs.slice().reverse().find((log) => log.surface)?.surface,
    index: resumeFrom?.blockIndex ?? 0, started: Boolean(resumeFrom), inBlock: Boolean(resumeFrom?.setIndex),
    firstSide: undefined as Block['firstSide'],
  }))
  const kit = useMemo(() => skillWorkoutKit(state, supplied.request), [state, supplied.request])
  const plannedSurface = useMemo(() => skillWorkoutSurface(state, supplied.request, openedAt), [state, supplied.request, openedAt])
  const surface = defaultSurface(kit, supportChoice.surface ?? plannedSurface)
  const workout = useMemo(() => {
    if (surface === plannedSurface || !supplied.request || supplied.kind === 'template' || isPainSafe(supplied)) return supplied
    const request = { ...supplied.request, surface }
    const fresh = finalizeWorkout(state, request, checkIn ?? undefined, openedAt)
    if (!supportChoice.started && !supplied.continuation) return fresh
    const adjusted = rebaseSurfaceHolds(supplied, fresh, supportChoice.index, supportChoice.inBlock)
    if (supportChoice.inBlock && supportChoice.firstSide && adjusted.blocks[supportChoice.index]) {
      const blocks = adjusted.blocks.map((b, i) => i === supportChoice.index ? { ...b, firstSide: supportChoice.firstSide } : b)
      return { ...adjusted, request, blocks }
    }
    return { ...adjusted, request }
  }, [supplied, surface, plannedSurface, state, checkIn, openedAt, supportChoice])
  // A pre-update or adult-authored draft may contain a true maximum. The review screen can recover
  // even an interrupted stopwatch reading without asking a younger athlete to repeat that effort.
  const reviewOlderMaximum = Boolean(resumeFrom && conservative(state.profile) && (workout.kind === 'test' ||
    (workout.kind === 'micro' && !workout.id.startsWith('micro-easy-')) || workout.blocks.some(isMaximumRound)))
  const [sessionId] = useState(() => resumeFrom ? restoredId(resumeFrom) : newId())
  const openedEpoch = useRef(state.epoch).current
  const [measuringWalk, setMeasuringWalk] = useState(false)
  const walkOfferKept = useRef(false)
  // Everything in #root sits behind this full-screen session.
  useInertBackground()
  const restoredSetup = restoredSessionSetup(resumeFrom, state.settings)
  const resumeExerciseId = resumeFrom ? workout.blocks[resumeFrom.blockIndex]?.exerciseId : undefined
  const resumeLatency = stopAllowanceFor(
    resumeFrom ? workout.blocks[resumeFrom.blockIndex]?.section : undefined,
    resumeExerciseId,
    state.settings.stopLatencySec,
    !restoredSetup.walkedBack,
    state.settings.walkBackSec,
  )
  const [attemptReport, setAttemptReport] = useState(() => restoredAttemptReport(state, resumeFrom))
  const [editingSymptom, setEditingSymptom] = useState(false)
  const [liveReportOpen, setLiveReportOpen] = useState(false)
  const [phase, setPhase] = useState<Phase>(
    resumeFrom
      ? resumeFrom.phase === 'summary' || attemptReport || reviewOlderMaximum
        ? 'summary'
        : resumeFrom.phase === 'rest' && (resumeFrom.restEndsAt ?? 0) > Date.now()
          ? 'rest'
          : 'ready'
      : 'intro',
  )
  const [bi, setBi] = useState(resumeFrom?.blockIndex ?? 0)
  const [si, setSi] = useState(resumeFrom?.setIndex ?? 0)
  const [logs, setLogs] = useState<SetLog[]>(resumeFrom?.logs ?? [])
  const logsRef = useRef(logs)
  logsRef.current = logs
  /**
   * Which logged sets belong to which block, by timestamp. The next set's
   * target is derived from them (see lib/autoregulate), so an edited value, a
   * rating or an "interrupted" end reason feeds straight back into it.
   */
  const [blockLogAts, setBlockLogAts] = useState<Record<number, number[]>>(() => resumeFrom?.blockLogAts ?? {})
  const [skippedByBlock, setSkippedByBlock] = useState<Record<number, number>>(() => resumeFrom?.skippedByBlock ?? {})
  const skippedRounds = Object.values(skippedByBlock).reduce((n, count) => n + count, 0)
  /** Move-on suggestions the athlete waved away, by block and set count. */
  const [keptGoing, setKeptGoing] = useState<Set<string>>(() => new Set())
  const [now, setNow] = useState(() => Date.now())
  const [leadEnd, setLeadEnd] = useState(0)
  const [holdStart, setHoldStart] = useState(0)
  const [restEnd, setRestEnd] = useState(resumeFrom?.restEndsAt ?? 0)
  /** Duration the current rest was started with — the ring's denominator. */
  const [restTotal, setRestTotal] = useState(resumeFrom?.restTotal ?? 0)
  const [pendingReps, setPendingReps] = useState(0)
  const [rpe, setRpe] = useState<number | undefined>(resumeFrom?.rpe)
  const [notes, setNotes] = useState(resumeFrom?.notes ?? '')
  /**
   * A hold cut short by the page being hidden, awaiting log-or-redo: the
   * credited value, and the stopwatch reading behind it. The raw reading used
   * to be dropped on the way, so a logged interruption looked like an
   * ordinary measured hold.
   */
  const restoredHolding = Boolean(resumeFrom?.wasHolding && resumeFrom.holdElapsed > 0)
  const [interrupted, setInterrupted] = useState<number | null>(
    resumeFrom?.interrupted !== undefined
      ? resumeFrom.interrupted
      : restoredHolding
        ? Math.max(0, round1(resumeFrom!.holdElapsed - resumeLatency))
        : null,
  )
  const [interruptedRaw, setInterruptedRaw] = useState<number | null>(
    resumeFrom?.interrupted !== undefined
      ? (resumeFrom.interruptedRaw ?? null)
      : restoredHolding
        ? round1(resumeFrom!.holdElapsed)
        : null,
  )
  const [events, setEvents] = useState<SessionEvents | null>(null)
  const [savedSession, setSavedSession] = useState<Session | null>(null)
  const [confirmExit, setConfirmExit] = useState(false)
  const [showDemo, setShowDemo] = useState(false)
  const [showRpeHelp, setShowRpeHelp] = useState(false)
  const [problemReportOpen, setProblemReportOpen] = useState(false)
  /** Fullscreen clip review is open: the session holds its rest clock and keyboard for it. */
  const [reviewOpen, setReviewOpen] = useState(false)
  const [selfCheckOpen, setSelfCheckOpen] = useState(false)
  /**
   * The live preview shows the scene on its side: the phone has been turned as
   * asked, but rotation lock kept the frame portrait. The judge turns such a
   * clip back, so the "turn the phone" prompt stands down.
   */
  const [previewOnItsSide, setPreviewOnItsSide] = useState(false)
  const cameraChoice = supplied.request?.routineCamera
  const [cameraOn, setCameraOn] = useState(resumeFrom?.cameraOn ?? cameraChoice?.film ?? restoredSetup.cameraOn)
  const autoAnalyze = cameraChoice?.autoAnalyze ?? state.settings.autoAnalyze
  /**
   * Whether the athlete had to climb out of the position and walk to the phone
   * to stop the last hold.
   *
   * A per-set fact rather than a profile one: the same athlete films some sets
   * and stops others from arm's reach, and a single global answer is wrong
   * half the time. Settings supplies the opening guess, the rest screen offers
   * a one-tap correction, and the corrected answer carries to the next set so
   * it only ever costs a tap when it is actually wrong.
   */
  const [walkedBack, setWalkedBack] = useState(restoredSetup.walkedBack)
  /** Clips still being finalised and stored. */
  const [clipsFinalizing, setClipsFinalizing] = useState(0)
  /** Whether the rep set in progress is being filmed, or lost its recording part-way. */
  const [repFilming, setRepFilming] = useState<'off' | 'on' | 'lost'>('off')
  /** Rep sets whose clip is still being written, by log time. */
  const [pendingRepClips, setPendingRepClips] = useState<ReadonlySet<number>>(() => new Set())
  /** Rungs of a push-up line this session opened, for the celebration. */
  const [rungsOpened, setRungsOpened] = useState<ReturnType<typeof rungsOpenedBy>>([])
  /**
   * Form checks in flight, by operation. Only the operation that set busy can
   * clear it: keying by set let an older check finish and clear the flag while
   * a newer check of the same set was still running.
   */
  const [busyOps, setBusyOps] = useState<Set<string>>(() => new Set())
  /** The app is hidden; nothing that was running keeps running unseen. */
  const [suspended, setSuspended] = useState(false)
  const [finishedEarly, setFinishedEarly] = useState(resumeFrom?.finishedEarly === true || Boolean(attemptReport?.returnTo) ||
    (reviewOlderMaximum && resumeFrom!.logs.length < workout.blocks.reduce((count, b) => count + b.sets, 0)))
  const recorder = useFormRecorder()
  const [showCheckIn, setShowCheckIn] = useState(askCheckIn && !resumeFrom)
  const [insight, setInsight] = useState<{ delta: number; label: string } | null>(null)
  const [debrief, setDebrief] = useState<CoachDecision[]>([])
  const ringSize = useRingSize(290)
  const sessionRef = useRef<HTMLDivElement | null>(null)
  /**
   * When training actually started — stamped on "Begin session", not on mount.
   *
   * Opening a workout is not training: the intro screen is a plan you might
   * read for a minute, walk away from, or back out of entirely. 0 means "not
   * started yet".
   */
  const startedAtRef = useRef(resumeFrom?.startedAt ?? 0)
  /**
   * When training ended — stamped the moment the summary opens. Time spent
   * reviewing clips, rating sets and writing notes is not training; saving
   * with Date.now() used to add all of it to the session's duration.
   */
  const endedAtRef = useRef(resumeFrom?.endedAt ?? attemptReport?.at ?? (reviewOlderMaximum ? resumeFrom!.savedAt : 0))
  const restoredPausedMs =
    Math.max(0, resumeFrom?.pausedMs ?? 0) +
    (resumeFrom?.startedAt && resumeFrom.pausedAt
      ? Math.max(0, (endedAtRef.current || Date.now()) - resumeFrom.pausedAt)
      : 0)
  /** Completed time spent outside the app during training. */
  const pausedMsRef = useRef(restoredPausedMs)
  /** Start of the current inactive period, if the app is hidden mid-training. */
  const hiddenAtRef = useRef<number | null>(null)
  const lastBeepRef = useRef(-1)
  const targetHitRef = useRef(false)
  const lastCountRef = useRef(-1)
  const prBuzzedRef = useRef(false)
  const leadStartedAtRef = useRef(0)
  const leadUsedRef = useRef(0)
  /** Hold elapsed frozen at the moment the page was hidden. */
  const frozenElapsedRef = useRef<number | null>(null)
  /** Claimed synchronously so one hold cannot be logged twice. */
  const stoppingHoldRef = useRef(false)
  /** The phase whose Space action has already been claimed this render. */
  const spaceClaimRef = useRef<Phase | null>(null)
  /** Current phase, readable from async callbacks without going stale. */
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  /** This attempt was started with a live camera and is meant to be recorded. */
  const filmAttemptRef = useRef(false)
  /** Recording actually began for this attempt, and how long after the hold did. */
  const recordingRef = useRef<{ offsetSec: number } | null>(null)
  /** Set once saved: late camera results and clips then update the saved session. */
  const savedSessionIdRef = useRef<string | null>(null)
  const savingRef = useRef(false)
  // A new phase re-arms the keyboard: the claim only exists to collapse the
  // burst of events that arrives before this render.
  useEffect(() => {
    spaceClaimRef.current = null
  }, [phase])
  /**
   * The exact set the interrupted hold belongs to. Without this the recovery
   * card would follow you to later exercises and could log a planche hold as
   * reps of whatever came next.
   */
  const interruptedAt = useRef<SessionDraft['interruptedAt'] | null>(
    resumeFrom && (resumeFrom.interrupted !== undefined || restoredHolding)
      ? { bi: resumeFrom.blockIndex, si: resumeFrom.setIndex, ...resumeFrom.interruptedAt,
          stoppedAt: resumeFrom.interruptedAt?.stoppedAt ?? resumeFrom.pausedAt ?? resumeFrom.savedAt }
      : null,
  )
  const interruptionHeading = useRef<HTMLHeadingElement>(null)

  useWakeLock(phase !== 'summary' && phase !== 'celebrate')

  useEffect(() => {
    sessionRef.current?.focus()
  }, [])
  useEffect(() => {
    if (interrupted !== null && !suspended) interruptionHeading.current?.focus()
  }, [interrupted, suspended, phase])

  // A swipe that ran past the end of a session screen used to scroll the page
  // lying behind it.
  useEffect(() => {
    document.documentElement.classList.add('session-open')
    return () => document.documentElement.classList.remove('session-open')
  }, [])

  /**
   * Set-to-set advice for a block: the next target and why, read from the
   * sets already logged in it (which blocks qualify: `adjustsSetToSet`).
   */
  const adviceFor = useCallback(
    (blockIndex: number, current: SetLog[]): NextSetAdvice | null => {
      const planned = workout.blocks[blockIndex]
      if (!planned || !adjustsSetToSet(planned, workout.kind, Boolean(EXERCISE_BY_ID[planned.exerciseId]?.perSide))) {
        return null
      }
      const ats = blockLogAts[blockIndex] ?? []
      if (!ats.length) return null
      const done: SetOutcome[] = ats
        .map((at) => current.find((log) => log.at === at))
        .filter((log): log is SetLog => log !== undefined && (!isSurfaceAware(EXERCISE_BY_ID[planned.exerciseId]) ||
          log.surface === surface || (!log.surface && !supportChoice.surface)))
        .map((log) => ({
          value: log.value,
          target: log.target,
          rating: humanRating(log.form),
          nonCapacity: endedForNonCapacityReason(log),
          ...(log.calledAtTarget ? { atTarget: true } : {}),
        }))
      if (!done.length) return null
      if (planned.target.kind === 'hold') {
        return adviseNextHold(
          planned.target.sec,
          done,
          setToSetCeiling(currentStepForExercise(state, planned.exerciseId), planned.exerciseId),
        )
      }
      return adviseNextReps(planned.target.reps, done)
    },
    [workout, blockLogAts, state, surface, supportChoice.surface],
  )
  /** A block as it stands now: the plan, with the target the session has moved it to. */
  const blockAt = useCallback(
    (blockIndex: number, current: SetLog[]): Block | undefined => {
      const planned = workout.blocks[blockIndex]
      const advice = planned ? adviceFor(blockIndex, current) : null
      if (!planned || !advice) return planned
      const plannedValue = planned.target.kind === 'hold' ? planned.target.sec : planned.target.reps
      if (advice.target === plannedValue) return planned
      return {
        ...planned,
        target: planned.target.kind === 'hold' ? { kind: 'hold', sec: advice.target } : { kind: 'reps', reps: advice.target },
      }
    },
    [workout, adviceFor],
  )
  const block = blockAt(bi, logs)
  const exercise = block ? EXERCISE_BY_ID[block.exerciseId] : undefined
  /** Raw rounds, which is what the progress bar and the "n/N sets" counter track. */
  const totalSets = useMemo(() => workout.blocks.reduce((n, b) => n + b.sets, 0), [workout])
  const doneSets = logs.length
  /**
   * Unilateral work runs twice per set so both sides get the same dose. The
   * weaker side goes first while the athlete is freshest. The set counter
   * still shows real rounds.
   */
  const perSide = Boolean(exercise?.perSide)
  const practiceBySide = useMemo(() => unilateralPractice(state.sessions, openedAt, surface), [state.sessions, openedAt, surface])
  const sidePractice = block ? practiceBySide.get(block.exerciseId) : undefined
  const sideFor = useCallback(
    (setIndex: number, b?: Block): 'left' | 'right' => {
      const first = b?.firstSide ?? (b && practiceBySide.get(b.exerciseId)?.firstSide) ?? 'left'
      return setIndex % 2 === 0 ? first : first === 'left' ? 'right' : 'left'
    },
    [practiceBySide],
  )
  const side = sideFor(si, block)
  const setup = exercise && assistApplies(exercise) ? state.setups?.[exercise.id] : undefined
  const assistedReference = useMemo(() => exercise && setup && lastAssistedPractice(state.sessions, {
    exerciseId: exercise.id, surface: isSurfaceAware(exercise) ? surface : undefined, side: perSide ? side : undefined,
    assist: setup.assist, assistNote: setup.note, placeId: workout.request?.placeId,
  }, startedAtRef.current || Date.now()), [exercise, setup, state.sessions, surface, perSide, side, workout.request?.placeId])
  const pendingHere = interrupted !== null && interruptedAt.current?.bi === bi && interruptedAt.current.si === si
  const roundsPerSet = perSide ? 2 : 1
  const displaySet = Math.floor(si / roundsPerSet) + 1
  const displayTotal = block ? Math.ceil(block.sets / roundsPerSet) : 0
  // The record to beat includes anything already set earlier in this session,
  // otherwise a second, weaker set would celebrate as a PR too.
  const bestBefore = useMemo(() => {
    if (!exercise || (setup && setup.assist !== 'none')) return undefined
    const surfaceAware = isSurfaceAware(exercise)
    const stored = perSide ? sideRecord(state.sessions, exercise.id, side, surfaceAware ? surface : undefined) : surfaceAware
      ? recordForSurface(state.prs[exercise.id], surface)?.value
      : state.prs[exercise.id]?.value
    // A warm-up primer is a deliberately easy hold, not a best to beat: as one
    // it turned the first working set of a new athlete's leans into "PR
    // secured — exit under control" seconds before the target.
    const thisSession = logs.reduce(
      (best, log) =>
        log.exerciseId === exercise.id &&
        isRecordSet(log) && (!perSide || log.side === side) &&
        (!surfaceAware || log.surface === surface) &&
        log.value > best
          ? log.value
          : best,
      0,
    )
    if (stored === undefined && thisSession === 0) return undefined
    return Math.max(stored ?? 0, thisSession)
  }, [exercise, setup, state.prs, state.sessions, logs, surface, perSide, side])
  const leadSec = leadInSecondsFor(exercise?.id)
  // A warm-up drill or a cool-down stretch is done at its prescribed count:
  // nothing comes off it (a stretch once logged 2.1s of 4.4s held).
  const latency =
    exercise?.type === 'hold'
      ? stopAllowanceFor(block?.section, exercise.id, state.settings.stopLatencySec, !walkedBack, state.settings.walkBackSec)
      : 0
  // A rung of a push-up line the athlete is on. Its sets are filmed too: the
  // replay, checked by the athlete, is the only evidence a rep standard has.
  const rung = useMemo(
    () => (block && exercise?.type === 'reps' ? rungInPlay(state, exercise.id, block) : null),
    [state, block, exercise],
  )
  // Film every key hold on the road. Most use pose geometry; Frog Stand keeps
  // the replay for an explicit checklist review instead.
  const pullFrame = block?.userPlanned && exercise?.type === 'reps' ? pullReplayFrame(exercise.id) : undefined
  const filmable = Boolean(exercise && ((block?.section === 'main' && isFilmable(exercise.id)) || rung || pullFrame))
  /** The athlete wants this set filmed — intent, not capability. */
  const wantsFilm = Boolean(filmable && cameraOn && recorder.supported)
  const cameraLive = recorder.status === 'live' || recorder.status === 'recording'
  const cameraFailure = wantsFilm ? CAMERA_FAILURE[recorder.status] : undefined
  /** A filmed attempt waits for a live camera; a timer-only one never does. */
  const startWaitsForCamera = wantsFilm && (recorder.status === 'starting' || recorder.status === 'off')

  // Spin the pose model up while the athlete is still getting into position,
  // so an automatic check lands right after the clip instead of stalling on
  // the model load.
  useEffect(() => {
    if (wantsFilm && autoAnalyze && exercise && isFilmable(exercise.id) && !isReviewOnly(exercise.id)) warmDetector()
  }, [wantsFilm, autoAnalyze, exercise?.id])

  // Shared 100ms clock (also keeps the header session-elapsed ticking).
  useEffect(() => {
    if (phase === 'summary' || phase === 'celebrate') return
    const t = window.setInterval(() => setNow(Date.now()), 100)
    return () => window.clearInterval(t)
  }, [phase])

  const leadRemaining = Math.max(0, (leadEnd - now) / 1000)
  const holdElapsed = phase === 'hold' ? Math.max(0, (now - holdStart) / 1000) : 0
  /**
   * What the hold would be logged as if it were stopped now. The cues for an
   * athlete still in position follow the time actually held (`holdCues`): the
   * stop allowance happens after the hold, and taking it off the cues made the
   * target call five seconds late whenever the phone was across the room.
   */
  const holdCredited = Math.max(0, holdElapsed - latency)
  const cues = holdCues(
    holdElapsed,
    latency,
    phase === 'hold' && block?.target.kind === 'hold' ? block.target.sec : 0,
    bestBefore,
    // An unlock attempt, a next-shape attempt or a max test is a bar the
    // logged value must clear. A minimum dose's next-shape holds are not: they
    // are short on purpose, and banking called a 3s hold at 8s held.
    block?.role === 'attempt' || (block?.role === 'bridge' && workout.kind !== 'micro') || workout.kind === 'test',
  )
  const restRemaining = Math.max(0, (restEnd - now) / 1000)

  // Mirror the live session to storage on every meaningful change, and again
  // the instant the page is hidden — a backgrounded tab can be discarded by
  // the OS without warning, and this is what makes that survivable.
  useLayoutEffect(() => {
    if (phase === 'celebrate') return
    const snapshot = () => {
      if (!canEdit() || savedSessionIdRef.current) return
      // Once the screen is off the athlete is no longer holding, so the
      // elapsed value is frozen at the moment the page was hidden rather
      // than left to climb while the tab is torn down.
      const live = Math.max(0, (Date.now() - holdStart) / 1000)
      const elapsed = phase === 'hold' ? (frozenElapsedRef.current ?? live) : 0
      saveDraft({
        sessionId,
        epoch: openedEpoch,
        workout,
        startedAt: startedAtRef.current,
        pausedMs: pausedMsRef.current,
        ...(hiddenAtRef.current !== null ? { pausedAt: hiddenAtRef.current } : {}),
        blockIndex: bi,
        setIndex: si,
        logs,
        wasHolding: phase === 'hold',
        holdElapsed: elapsed,
        ...(phase === 'hold' ? { interruptedAt: { bi, si, ...(perSide ? { side } : {}), ...(hiddenAtRef.current !== null ? { stoppedAt: hiddenAtRef.current } : {}) } } : {}),
        restEndsAt: phase === 'rest' || attemptReport?.returnTo === 'rest' ? restEnd : null,
        restTotal,
        ...(checkIn ? { checkIn } : {}),
        // These are live session choices. Falling back to Settings after a
        // crash can change the next hold's seconds or reopen a camera the
        // athlete explicitly switched off.
        walkedBack,
        cameraOn,
        surface,
        phase: phase === 'rest' || phase === 'summary' ? phase : 'ready',
        ...(interrupted !== null && interruptedAt.current
          ? {
              interrupted,
              interruptedAt: interruptedAt.current,
              ...(interruptedRaw !== null ? { interruptedRaw } : {}),
            }
          : {}),
        ...(endedAtRef.current ? { endedAt: endedAtRef.current } : {}),
        ...(finishedEarly ? { finishedEarly: true } : {}),
        ...(attemptReport ? { attemptReport: { at: attemptReport.at, setAt: attemptReport.setAt, returnTo: attemptReport.returnTo } } : {}),
        ...(Object.keys(blockLogAts).length ? { blockLogAts } : {}),
        ...(skippedRounds ? { skippedByBlock } : {}),
        rpe,
        notes,
      })
    }
    snapshot()
    /**
     * One suspend action for every phase. Hiding an active hold already ended
     * it; Ready and the lead-in used to keep the camera open and the
     * countdown running, so a phone in a pocket could start a hold — and a
     * recording — that nobody was in.
     */
    const suspend = () => {
      if (startedAtRef.current && !endedAtRef.current && hiddenAtRef.current === null) {
        hiddenAtRef.current = Date.now()
      }
      if (phase === 'hold') {
        const stoppedAt = hiddenAtRef.current ?? Date.now()
        const raw = Math.max(0, (stoppedAt - holdStart) / 1000)
        frozenElapsedRef.current = raw
        // Hidden time is unknowable. End the attempt now rather than letting a
        // locked phone manufacture a PR; the athlete can log or redo it. The
        // same allowance as stopping it yourself is held back, because the
        // moment the position was left is not known either.
        setInterrupted(Math.max(0, round1(raw - latency)))
        setInterruptedRaw(round1(raw))
        interruptedAt.current = { bi, si, stoppedAt, ...(perSide ? { side } : {}) }
        stoppingHoldRef.current = true
        // Footage of an interrupted attempt is not kept: it cannot be lined
        // up with a value the athlete has not chosen yet.
        if (filmAttemptRef.current) void recorder.stop()
        filmAttemptRef.current = false
        recordingRef.current = null
        setPhase('ready')
      } else if (phase === 'lead') {
        filmAttemptRef.current = false
        setPhase('ready')
      } else if (phase === 'reps' && filmAttemptRef.current) {
        // The footage ends where the app was hidden, so it cannot show the
        // whole set. The set is still logged by hand; it just has no replay.
        void recorder.stop()
        filmAttemptRef.current = false
        recordingRef.current = null
        setRepFilming('lost')
      }
      recorder.release()
      setSuspended(true)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        suspend()
        // React state may not flush before a hidden tab is discarded; this
        // synchronous write still carries the frozen hold.
        snapshot()
      } else {
        const resumedAt = Date.now()
        if (hiddenAtRef.current !== null) {
          pausedMsRef.current += Math.max(0, resumedAt - hiddenAtRef.current)
          hiddenAtRef.current = null
          setNow(resumedAt)
        }
        frozenElapsedRef.current = null
        setSuspended(false)
        snapshot()
      }
    }
    const onPageHide = () => {
      if (startedAtRef.current && !endedAtRef.current && hiddenAtRef.current === null) {
        hiddenAtRef.current = Date.now()
      }
      if (phase === 'hold' && frozenElapsedRef.current === null) {
        frozenElapsedRef.current = Math.max(0, (Date.now() - holdStart) / 1000)
      }
      snapshot()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    // Keep the live value fresh while visible, so an abrupt kill still
    // recovers a realistic number.
    const iv =
      phase === 'hold'
        ? window.setInterval(() => {
            if (document.visibilityState === 'visible') snapshot()
          }, 2000)
        : undefined
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      if (iv) window.clearInterval(iv)
    }
  }, [
    phase,
    bi,
    si,
    perSide,
    side,
    logs,
    holdStart,
    restEnd,
    restTotal,
    rpe,
    notes,
    workout,
    latency,
    recorder,
    interrupted,
    interruptedRaw,
    checkIn,
    walkedBack,
    cameraOn,
    surface,
    finishedEarly,
    attemptReport,
    blockLogAts,
    skippedByBlock,
    skippedRounds,
    canEdit,
    sessionId,
    openedEpoch,
  ])

  // Say what was recovered, not that nothing was lost — an interrupted hold
  // is exactly the thing that may have been.
  useEffect(() => {
    if (!resumeFrom) return
    const n = resumeFrom.logs.length
    pushToast(
      `Session restored — ${n} set${n === 1 ? '' : 's'} logged so far${
        interrupted !== null ? '. Your last hold was interrupted: choose whether to log it' : ''
      }.`,
      'success',
      5500,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Open the camera while setting up so the shot can be framed, and close it
  // again as soon as filming is not imminent — no stray camera light.
  const { prepare: prepareCamera, release: releaseCamera } = recorder
  useEffect(() => {
    if (suspended) return
    if (phase === 'ready') {
      if (wantsFilm && !pendingHere) void prepareCamera()
      else releaseCamera()
    } else if (phase !== 'lead' && phase !== 'hold' && !(phase === 'reps' && filmAttemptRef.current)) {
      releaseCamera()
    }
  }, [phase, wantsFilm, pendingHere, suspended, prepareCamera, releaseCamera])

  // Countdown cues for lead-in and rest: spoken when voice is on, ticks otherwise.
  useEffect(() => {
    if (phase !== 'lead' && phase !== 'rest') return
    if (phase === 'rest' && (problemReportOpen || reviewOpen || selfCheckOpen || editingSymptom || liveReportOpen)) return
    const remaining = phase === 'lead' ? leadRemaining : restRemaining
    const whole = Math.ceil(remaining)
    if (whole <= 3 && whole >= 1 && whole !== lastBeepRef.current) {
      lastBeepRef.current = whole
      if (state.settings.voice) speak(String(whole))
      else if (state.settings.beeps) sfx.tick()
    }
  }, [phase, leadRemaining, restRemaining, problemReportOpen, reviewOpen, selfCheckOpen, editingSymptom, liveReportOpen, state.settings.beeps, state.settings.voice])

  // Lead-in finished → the hold starts.
  useEffect(() => {
    if (phase === 'lead' && leadRemaining <= 0) {
      sfx.go()
      const startedAt = Date.now()
      recordingRef.current = null
      // Recording starts with the hold, not with the lead-in — and only from a
      // camera that was live when the attempt began. A late camera never
      // starts a recording mid-hold: its clip's first frame would not be the
      // hold's first second, and the judge would grade the wrong window.
      if (filmAttemptRef.current) {
        void recorder.start().then((ok) => {
          if (ok) {
            recordingRef.current = { offsetSec: Math.max(0, (Date.now() - startedAt) / 1000) }
          } else if (filmAttemptRef.current) {
            filmAttemptRef.current = false
            pushToast('The camera stopped before this hold started — it is timed, but not filmed.', 'info', 4500)
          }
        })
      }
      if (state.settings.voice) speak('Go')
      targetHitRef.current = false
      lastCountRef.current = -1
      prBuzzedRef.current = false
      leadUsedRef.current = Math.max(0, (startedAt - leadStartedAtRef.current) / 1000)
      stoppingHoldRef.current = false
      setHoldStart(startedAt)
      setPhase('hold')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, leadRemaining, state.settings.voice])

  // Rest finished → back to ready. Never underneath an open review or report:
  // finishing the rest must not dismiss the clip someone is looking at.
  useEffect(() => {
    if (phase === 'rest' && restRemaining <= 0 && !problemReportOpen && !reviewOpen && !selfCheckOpen && !editingSymptom && !liveReportOpen) {
      sfx.go()
      if (state.settings.voice) speak('Rest over')
      lastBeepRef.current = -1
      setPhase('ready')
    }
  }, [phase, restRemaining, problemReportOpen, reviewOpen, selfCheckOpen, editingSymptom, liveReportOpen, state.settings.voice])

  // The live elbow cue (beta): only on a filmed hold of a position whose
  // profile checks the elbows, and only when the athlete turned it on.
  const liveCue = useLiveElbowCue({
    active:
      phase === 'hold' &&
      state.settings.liveCues === true &&
      recorder.status === 'recording' &&
      exercise !== undefined &&
      POSE_PROFILES[exercise.id]?.minElbowDeg !== undefined,
    getStream: recorder.getStream,
    // Measured from this athlete's lockout, like the verdict after the set.
    minElbowDeg:
      exercise && POSE_PROFILES[exercise.id]
        ? withLockout(POSE_PROFILES[exercise.id], currentLockoutDeg()).minElbowDeg
        : undefined,
    onCue: () => {
      buzz([60, 40, 60])
      if (state.settings.voice) speak('Lock your elbows')
      else if (state.settings.beeps) sfx.tick()
    },
  })

  // Chime + announce when the target is reached mid-hold.
  useEffect(() => {
    if (phase !== 'hold' || !block || block.target.kind !== 'hold') return
    if (!targetHitRef.current && cues.targetReached) {
      targetHitRef.current = true
      // The call takes the next count when it is close: a banked call lands on
      // held = target + allowance (25s for a 20s bar), and speak() cancels what
      // is playing — so "Target" was cut off by "25" on every default unlock
      // attempt and re-test, and with a measured 4.6s walk by the "25" that
      // came 0.4s after it.
      const nextCount = Math.ceil(cues.heldSec / 5) * 5
      lastCountRef.current = nextCount - cues.heldSec < 1.5 ? nextCount : Math.floor(cues.heldSec)
      sfx.target()
      buzz(40)
      if (state.settings.voice) speak('Target')
    }
  }, [phase, cues.targetReached, cues.heldSec, block, state.settings.voice])

  // Spoken 5-second counts mid-hold — the screen is unreadable upside-down.
  useEffect(() => {
    if (phase !== 'hold' || !state.settings.voice || !block) return
    const whole = Math.floor(cues.heldSec)
    const target = block.target.kind === 'hold' ? block.target.sec : 0
    if (whole >= 5 && whole % 5 === 0 && whole !== target && whole !== lastCountRef.current) {
      lastCountRef.current = whole
      speak(String(whole))
    }
  }, [phase, cues.heldSec, block, state.settings.voice])

  // Haptic pulse the moment a live hold becomes a PR — on the logged value, so
  // walking time is never celebrated — and never before the target: a buzz
  // mid-set reads as the call to stop.
  const hasHoldTarget = block?.target.kind === 'hold' && block.target.sec > 0
  useEffect(() => {
    if (phase !== 'hold' || prBuzzedRef.current) return
    if (cues.pr && (cues.targetReached || !hasHoldTarget)) {
      prBuzzedRef.current = true
      buzz([30, 40, 30])
    }
  }, [phase, cues.pr, cues.targetReached, hasHoldTarget])

  /**
   * Leave the intro and start the clock. Both the button and the Space key
   * come through here so the two can never disagree about when a session
   * began, and a resumed session keeps its original start time.
   */
  const startSession = useCallback(() => {
    if (!startedAtRef.current) {
      startedAtRef.current = Date.now()
      pausedMsRef.current = 0
      hiddenAtRef.current = null
    }
    setPhase('ready')
  }, [])

  /** Training is over: fix its end now, before any review time accrues. */
  const enterSummary = useCallback((early: boolean) => {
    lastBeepRef.current = -1
    if (!endedAtRef.current) endedAtRef.current = Date.now()
    if (early) setFinishedEarly(true)
    setPhase('summary')
  }, [])

  const advance = useCallback(
    (withRest: boolean) => {
      lastBeepRef.current = -1
      const b = workout.blocks[bi]
      const isLastSet = si + 1 >= b.sets
      const isLastBlock = bi + 1 >= workout.blocks.length
      if (isLastSet && isLastBlock) {
        enterSummary(false)
        return
      }
      if (isLastSet) {
        setBi(bi + 1)
        setSi(0)
      } else {
        setSi(si + 1)
      }
      if (withRest) {
        // Both taken from the block just finished; the index has already moved
        // on, so reading it later would mix two different blocks' rests.
        setRestEnd(Date.now() + b.restSec * 1000)
        setRestTotal(b.restSec)
        setPhase('rest')
      } else {
        setPhase('ready')
      }
    },
    [bi, si, workout, enterSummary],
  )

  /** Move on without logging anything — by whole rounds, across blocks if needed. */
  const moveBy = useCallback(
    (rounds: number) => {
      lastBeepRef.current = -1
      const b = workout.blocks[bi]
      if (b) setSkippedByBlock((prev) => ({ ...prev, [bi]: Math.min(b.sets, (prev[bi] ?? 0) + rounds) }))
      if (b && si + rounds < b.sets) {
        setSi(si + rounds)
        setPhase('ready')
        return
      }
      if (bi + 1 < workout.blocks.length) {
        setBi(bi + 1)
        setSi(0)
        setPhase('ready')
        return
      }
      enterSummary(false)
    },
    [bi, si, workout, enterSummary],
  )

  /** One set's record, built for an explicit block and round. */
  const buildLog = useCallback(
    (blockIndex: number, setIndex: number, value: number, extra: LogExtra = {}): SetLog | null => {
      // The target this set was actually given, which may differ from the
      // plan once the session has adjusted it.
      const b = blockAt(blockIndex, logsRef.current)
      const ex = b ? EXERCISE_BY_ID[b.exerciseId] : undefined
      if (!b || !ex) return null
      // A snapshot of the remembered setup, so changing it later never
      // relabels this set.
      const remembered = assistApplies(ex) ? state.setups?.[ex.id] : undefined
      const { raw, timing, leadInSec, recordingOffsetSec, calledAtTarget } = extra
      return {
        exerciseId: ex.id,
        kind: ex.type,
        value,
        ...(raw !== undefined && Math.abs(raw - value) > 0.05 ? { raw } : {}),
        ...(ex.perSide ? { side: sideFor(setIndex, b) } : {}),
        ...(isSurfaceAware(ex) ? { surface } : {}),
        ...(ex.type === 'hold' && leadInSec !== undefined && leadInSec !== null ? { leadInSec: round1(leadInSec) } : {}),
        ...(ex.type === 'hold' && timing ? { timing } : {}),
        ...(remembered ? { assist: remembered.assist } : {}),
        ...(remembered?.assist && remembered.assist !== 'none' && remembered.note ? { assistNote: remembered.note } : {}),
        ...(recordingOffsetSec !== undefined && recordingOffsetSec > 0.25
          ? { recordingOffsetSec: round1(recordingOffsetSec) }
          : {}),
        ...(b.light ? { light: true } : {}),
        ...(calledAtTarget ? { calledAtTarget: true } : {}),
        target: b.target.kind === 'hold' ? b.target.sec : b.target.reps,
        section: b.section,
        at: extra.at ?? Date.now(),
      }
    },
    [blockAt, sideFor, surface, state.setups],
  )

  const logSet = useCallback(
    (value: number, extra: LogExtra = {}, then: 'advance' | 'finish' = 'advance') => {
      const entry = buildLog(bi, si, value, { leadInSec: leadUsedRef.current, ...extra })
      if (!entry) return
      setLogs((l) => [...l, entry])
      setBlockLogAts((m) => ({ ...m, [bi]: [...(m[bi] ?? []), entry.at] }))
      if (then === 'finish') enterSummary(true)
      else advance(true)
    },
    [bi, si, buildLog, advance, enterSummary],
  )

  const stopHold = useCallback(
    (then: 'advance' | 'finish' = 'advance') => {
      // A hold can only be stopped once.
      //
      // `phase` is read from a closure, and several events can fire before
      // React re-renders: holding the space bar auto-repeats, and an impatient
      // double tap on Stop is ordinary behaviour mid-workout. The ref is
      // claimed synchronously, so the duplicates have nothing left to do.
      if (stoppingHoldRef.current) return
      stoppingHoldRef.current = true
      const raw = round1((Date.now() - holdStart) / 1000)
      // You come out of the hold, then reach for the button. That gap is time
      // you were not actually holding, so it comes back off.
      const v = Math.max(0, round1(raw - latency))
      sfx.stop()
      if (bestBefore !== undefined && v > bestBefore) sfx.pr()
      const loggedAt = Date.now()
      const recording = recordingRef.current
      recordingRef.current = null
      if (filmAttemptRef.current && exercise) {
        filmAttemptRef.current = false
        const exId = exercise.id
        setClipsFinalizing((n) => n + 1)
        void recorder
          .stop()
          .then(async (blob) => {
            if (!blob) return
            const key = await saveClip(exId, blob, v)
            if (!key) {
              pushToast('The clip could not be saved. Your set is still logged.', 'danger', 5000)
              return
            }
            // Attached by timestamp, so it lands on this exact set even if the
            // athlete has moved on — and on the saved session if it was saved
            // before the clip finished.
            setLogs((current) => current.map((log) => (log.at === loggedAt ? { ...log, clipKey: key } : log)))
            const sessionId = savedSessionIdRef.current
            if (sessionId) dispatch({ type: 'ATTACH_SET_CLIP', sessionId, setAt: loggedAt, clipKey: key })
          })
          .finally(() => setClipsFinalizing((n) => Math.max(0, n - 1)))
      }
      const allowanceSec = round1(raw - v)
      const walkBack = Boolean(exercise && isMainProgressionHold(exercise.id) && walkedBack)
      const timing: SetTiming = {
        method: 'stopwatch',
        ...(allowanceSec > 0
          ? {
              allowanceSec,
              allowance: walkBack ? 'walk-back' : 'reaction',
              // Only an assumed walk may have missed a slow one (see stopBandSec).
              ...(walkBack && state.settings.walkBackSec !== undefined ? { walkMeasured: true } : {}),
            }
          : {}),
      }
      const calledAtTarget =
        block?.target.kind === 'hold' &&
        callMarksCompliance(block, workout.kind) &&
        stoppedAtTargetCall(raw, block.target.sec, latency)
      logSet(
        v,
        {
          raw,
          at: loggedAt,
          timing,
          ...(recording ? { recordingOffsetSec: recording.offsetSec } : {}),
          ...(calledAtTarget ? { calledAtTarget: true } : {}),
        },
        then,
      )
    },
    [holdStart, latency, bestBefore, exercise, block, recorder, logSet, walkedBack, dispatch, state.settings.walkBackSec],
  )

  const beginSet = useCallback(
    (film: boolean) => {
      if (!block || !exercise) return
      lastBeepRef.current = -1
      // Starting this round again is the "redo" of an interrupted attempt.
      if (interruptedAt.current?.bi === bi && interruptedAt.current?.si === si) {
        setInterrupted(null)
        setInterruptedRaw(null)
        interruptedAt.current = null
      }
      if (exercise.type === 'hold') {
        filmAttemptRef.current = film && recorder.status === 'live'
        const started = Date.now()
        leadStartedAtRef.current = started
        leadUsedRef.current = 0
        setLeadEnd(started + leadSec * 1000)
        setPhase('lead')
      } else {
        setPendingReps(block.target.kind === 'reps' ? block.target.reps : 0)
        // A rung's set is filmed from Begin to Log — and, exactly as for a
        // hold, only from a camera that is already live.
        const filming = film && recorder.status === 'live'
        filmAttemptRef.current = filming
        recordingRef.current = null
        setRepFilming(filming ? 'on' : 'off')
        if (filming) {
          void recorder.start().then((ok) => {
            if (ok || !filmAttemptRef.current) return
            filmAttemptRef.current = false
            setRepFilming('lost')
          })
        }
        setPhase('reps')
      }
    },
    [block, exercise, leadSec, recorder, bi, si],
  )

  /** Log a rep set, and close its recording when it had one. */
  const logReps = useCallback(
    (value: number) => {
      const loggedAt = Date.now()
      recordingRef.current = null
      if (filmAttemptRef.current && exercise) {
        filmAttemptRef.current = false
        const exId = exercise.id
        // A set with nothing in it has no rep to check, so its footage is not kept.
        const keep = value > 0
        setClipsFinalizing((n) => n + 1)
        if (keep) setPendingRepClips((current) => new Set(current).add(loggedAt))
        void recorder
          .stop()
          .then(async (blob) => {
            if (!keep) return
            if (!blob) {
              pushToast('No video came through. Your reps are still logged.', 'info')
              return
            }
            const key = await saveClip(exId, blob, 0, value)
            if (!key) {
              pushToast('The clip could not be saved. Your set is still logged.', 'danger', 5000)
              return
            }
            setLogs((current) => current.map((log) => (log.at === loggedAt ? { ...log, clipKey: key } : log)))
            const sessionId = savedSessionIdRef.current
            if (sessionId) dispatch({ type: 'ATTACH_SET_CLIP', sessionId, setAt: loggedAt, clipKey: key })
          })
          .finally(() => {
            setClipsFinalizing((n) => Math.max(0, n - 1))
            setPendingRepClips((current) => {
              const next = new Set(current)
              next.delete(loggedAt)
              return next
            })
          })
      }
      setRepFilming('off')
      logSet(value, { at: loggedAt })
    },
    [exercise, recorder, logSet, dispatch],
  )

  /** Back out of a countdown; nothing has been done yet, so nothing is logged. */
  const cancelLead = useCallback(() => {
    filmAttemptRef.current = false
    lastBeepRef.current = -1
    setPhase('ready')
  }, [])

  // Skipping a unilateral round skips its partner too, so a set is never
  // trained on one side only — including the final pair of a block, which
  // used to move only to the second side.
  const skipSet = useCallback(() => {
    const pairStart = perSide && si % 2 === 0 && block !== undefined && si + 1 < block.sets
    moveBy(pairStart ? 2 : 1)
  }, [moveBy, perSide, si, block])

  const skipBlock = useCallback(() => {
    const b = workout.blocks[bi]
    moveBy(b ? b.sets - si : 1)
  }, [moveBy, workout, bi, si])

  /**
   * Apply a form change to the exact set it belongs to — in this session, and
   * on the saved session if it has already been saved.
   */
  const commitForm = useCallback(
    (at: number, source: 'athlete' | 'camera', merge: (current: FormCheck | undefined) => FormCheck) => {
      setLogs((current) => current.map((log) => (log.at === at ? { ...log, form: merge(log.form) } : log)))
      const sessionId = savedSessionIdRef.current
      if (sessionId) {
        dispatch({ type: 'UPDATE_SET_FORM', sessionId, setAt: at, source, form: merge(undefined) })
      }
    },
    [dispatch],
  )
  const applyHuman = useCallback(
    (at: number, review: HumanReview) => commitForm(at, 'athlete', (current) => mergeHumanReview(current, review)),
    [commitForm],
  )
  const applyModel = useCallback(
    (at: number, reading: ModelReading) => {
      // The merge boundary refuses a reading taken over a stretch of the clip
      // this hold no longer occupies — a check that was still running when the
      // hold was re-timed. The newer timing needs its own check.
      const log = logsRef.current.find((candidate) => candidate.at === at)
      if (log && !readingFitsWindow(reading.auto, countedClipWindow(log))) {
        pushToast('A form check finished for this hold’s earlier timing and was not applied — run it again.', 'info', 5000)
        return
      }
      commitForm(at, 'camera', (current) => mergeModelReading(current, reading))
    },
    [commitForm],
  )
  const onBusyChange = useCallback((opId: string, busy: boolean) => {
    setBusyOps((current) => {
      if (busy === current.has(opId)) return current
      const next = new Set(current)
      if (busy) next.add(opId)
      else next.delete(opId)
      return next
    })
  }, [])

  const setEndReason = useCallback((at: number, reason: EndReason | undefined) => {
    setLogs((current) =>
      current.map((log) => {
        if (log.at !== at) return log
        const { endReason: _previous, ...rest } = log
        void _previous
        return reason ? { ...rest, endReason: reason } : rest
      }),
    )
  }, [])

  /** A joint report from the middle of a session reaches the record now, saved session or not. */
  const recordAttemptSymptom = useCallback(
    (symptom: AttemptSymptom, setAt?: number) => {
      const at = Date.now()
      const returnTo = phase === 'summary' ? undefined : phase === 'rest' ? 'rest' : 'ready'
      dispatch({
        type: 'RECORD_SYMPTOM',
        event: { at, ...symptom, source: 'attempt' },
      })
      setAttemptReport({ at, ...symptom, setAt, returnTo })
      setLiveReportOpen(false)
      if (returnTo) enterSummary(true)
    },
    [dispatch, phase, enterSummary],
  )

  /**
   * Re-time a hold from its clip. The marked interval is the measurement — no
   * allowance is taken off it — and the stopwatch reading stays in `raw`.
   */
  const applyVideoInterval = useCallback(
    (at: number, interval: { startSec: number; endSec: number }) => {
      const value = round1(interval.endSec - interval.startSec)
      const timing: SetTiming = {
        method: 'video',
        videoStartSec: Math.round(interval.startSec * 100) / 100,
        videoEndSec: Math.round(interval.endSec * 100) / 100,
      }
      setLogs((current) => current.map((log) => (log.at === at && log.kind === 'hold' ? { ...log, value, timing } : log)))
      const sessionId = savedSessionIdRef.current
      if (sessionId) dispatch({ type: 'UPDATE_SET_TIMING', sessionId, setAt: at, value, timing })
    },
    [dispatch],
  )

  /** A mis-tapped report is withdrawn by a correction, never deleted — history stays honest. */
  const undoAttemptSymptom = useCallback(
    (symptom: AttemptSymptom) => {
      if (!attemptReport) return
      dispatch({
        type: 'RECORD_SYMPTOM',
        event: { at: Math.max(Date.now(), attemptReport.at), ...symptom, source: 'attempt', correction: true, correctsAt: attemptReport.at },
      })
      setAttemptReport(null)
      if (attemptReport.returnTo && !reviewOlderMaximum) {
        pausedMsRef.current += Math.max(0, Date.now() - endedAtRef.current)
        endedAtRef.current = 0
        setFinishedEarly(false)
        setNow(Date.now())
        setPhase(attemptReport.returnTo === 'rest' && restEnd > Date.now() ? 'rest' : 'ready')
      }
    },
    [dispatch, attemptReport, restEnd, reviewOlderMaximum],
  )

  const adjustLastLog = useCallback((delta: number) => {
    setLogs((l) => {
      if (l.length === 0) return l
      const last = l[l.length - 1]
      const value = Math.max(0, round1(last.value + delta))
      // A hand edit replaces the value, not the observation: the timer's raw
      // reading stays on record and the set says it was edited, instead of
      // the reading being thrown away.
      // A rep count raised past what a replay review covered loses that review.
      if (last.kind === 'reps') return [...l.slice(0, -1), withRepCount(last, value)]
      return [...l.slice(0, -1), { ...last, value, timing: { method: 'edited' as const } }]
    })
  }, [])

  /**
   * Re-credit the hold just logged against the other stop-allowance.
   *
   * Recomputed from the untouched stopwatch reading rather than nudged, so
   * tapping back and forth always lands on exactly the same two numbers and
   * cannot drift. Only for plain stopwatch readings — an edited or
   * interrupted value is not a stopwatch reading any more.
   */
  const setWalkedBackForLog = useCallback(
    (at: number, didWalk: boolean) => {
      setWalkedBack(didWalk)
      setLogs((l) =>
        l.map((log) => {
          if (log.at !== at || log.kind !== 'hold' || log.raw === undefined) return log
          if (log.timing && log.timing.method !== 'stopwatch') return log
          const value = creditedHoldSeconds(
            log.raw,
            log.exerciseId,
            state.settings.stopLatencySec,
            !didWalk,
            state.settings.walkBackSec,
          )
          const allowanceSec = round1(log.raw - value)
          // The at-target reading follows the correction: kept only while the
          // corrected stop still fits coming down at the call.
          const atTarget = calledAtTargetAfterCorrection(
            log,
            didWalk,
            stopLatencySecondsFor(log.exerciseId, state.settings.stopLatencySec, !didWalk, state.settings.walkBackSec),
          )
          const { calledAtTarget: _previous, ...rest } = log
          return {
            ...rest,
            value,
            ...(atTarget ? { calledAtTarget: true } : {}),
            timing: {
              method: 'stopwatch',
              ...(allowanceSec > 0 ? { allowanceSec, allowance: didWalk ? ('walk-back' as const) : ('reaction' as const) } : {}),
            },
          }
        }),
      )
    },
    [state.settings.stopLatencySec, state.settings.walkBackSec],
  )

  /** The stopwatch correction shared by rest and the final summary screen. */
  const stopAllowanceCorrection = (log: SetLog) => {
    if (log.kind !== 'hold' || log.raw === undefined || !isMainProgressionHold(log.exerciseId)) return null
    if (log.timing && log.timing.method !== 'stopwatch') return null
    const credits = stopSetupCredits(log.raw, log.exerciseId, state.settings.stopLatencySec, state.settings.walkBackSec)
    if (credits.delta <= 0.05) return null
    const didWalk = Math.abs(log.value - credits.walkedBack) <= Math.abs(log.value - credits.withinReach)
    // Where the assumed walk ate most of a hold, say that it can be measured —
    // the setting is otherwise only found by someone already looking for it.
    const assumedWalkAteIt = didWalk && state.settings.walkBackSec === undefined && log.value < log.raw / 2
    return (
      <>
        <button
          onClick={() => setWalkedBackForLog(log.at, !didWalk)}
          className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 py-1.5 text-footnote font-medium text-ink2 transition hover:border-line-strong hover:text-ink"
        >
          <Icon name="rotate" size={13} className="text-accent-text" />
          {didWalk
            ? `Stopped it without getting up? +${credits.delta.toFixed(1)}s`
            : `Had to walk back to the phone? −${credits.delta.toFixed(1)}s`}
        </button>
        {assumedWalkAteIt ? (
          <p className="mx-auto mt-1.5 max-w-xs text-caption leading-relaxed text-ink3">
            Most of this hold went to an assumed {PROGRESSION_STOP_LATENCY_SEC.toFixed(1)}s walk back. Measure your own
            walk once in Settings → Phone within reach, and every main hold uses it.
          </p>
        ) : null}
      </>
    )
  }

  const clearInterrupted = useCallback(() => {
    setInterrupted(null)
    setInterruptedRaw(null)
    interruptedAt.current = null
  }, [])

  /**
   * Log the interrupted hold as what it is: an interrupted attempt, with the
   * timer's raw reading and the allowance held back, not a plain stopwatch set.
   */
  const logInterrupted = useCallback(() => {
    const where = interruptedAt.current
    if (interrupted === null || !where) return
    const raw = interruptedRaw ?? undefined
    const allowanceSec = raw !== undefined ? round1(raw - interrupted) : 0
    const entry = buildLog(where.bi, where.si, interrupted, {
      ...(where.stoppedAt !== undefined ? { at: where.stoppedAt } : {}),
      ...(raw !== undefined ? { raw } : {}),
      // The page was restored after this attempt, so its exact setup countdown
      // is unknowable. Leave it unspecified and let rest reconstruction use
      // the normal fallback.
      leadInSec: null,
      timing: {
        method: 'interrupted',
        ...(allowanceSec > 0.05 ? { allowanceSec, allowance: 'interruption' as const } : {}),
      },
    })
    clearInterrupted()
    if (!entry) return
    if (where.side && entry.side) entry.side = where.side
    setLogs((l) => [...l, entry])
    setBlockLogAts((m) => ({ ...m, [where.bi]: [...(m[where.bi] ?? []), entry.at] }))
    if (phaseRef.current === 'ready' && where.bi === bi && where.si === si) advance(true)
  }, [interrupted, interruptedRaw, buildLog, clearInterrupted, advance, bi, si])

  const requestExit = useCallback(() => {
    if (phase === 'celebrate') {
      onExit(savedSessionIdRef.current ?? undefined)
      return
    }
    // A countdown never runs on behind a dialog — it would start a hold, and
    // a recording, under it.
    if (phase === 'lead') cancelLead()
    setConfirmExit(true)
  }, [phase, onExit, cancelLead])

  /** Stop here and review what was actually done. Distinct from discarding it. */
  const finishEarly = useCallback(() => {
    setConfirmExit(false)
    if (phase === 'hold') {
      stopHold('finish')
      return
    }
    if (phase === 'lead') cancelLead()
    enterSummary(true)
  }, [phase, stopHold, cancelLead, enterSummary])

  const discard = useCallback(() => {
    if (canEdit()) clearDraft()
    recorder.release()
    onExit()
  }, [canEdit, recorder, onExit])

  const revisingOnly = !logs.length && Boolean(workout.continuation && (skippedRounds || attemptReport))
  const save = useCallback(() => {
    // Exactly once, however many taps arrive before the next render.
    if (!canEdit() || savingRef.current || savedSessionIdRef.current || (!logs.length && !revisingOnly)) return
    savingRef.current = true
    const savedAt = Date.now()
    const endedAt = endedAtRef.current || savedAt
    const partial = finishedEarly || logs.length < totalSets || Boolean(workout.deferredBlocks?.length)
    let remaining = partial && !attemptReport && workout.kind !== 'micro' && !(reviewOlderMaximum && workout.kind === 'test')
      ? remainingSkillWork({ ...workout, request: { source: workout.kind, ...workout.request, surface,
          ...(cameraChoice ? { routineCamera: { film: cameraOn, autoAnalyze } } : {}) },
        blocks: workout.blocks.map((b, i) => blockAt(i, logs) ?? b) }, logs, blockLogAts, skippedByBlock,
        (b) => practiceBySide.get(b.exerciseId)?.firstSide ?? 'left')
      : undefined
    if (remaining && reviewOlderMaximum) {
      const practice = remaining.blocks.filter((b) => !isMaximumRound(b))
      remaining = practice.some(resumableBlock) ? { ...remaining, blocks: practice } : undefined
    }
    const current = getState()
    const original = workout.continuation && current.sessions.find((s) => s.id === workout.continuation!.id)
    const from = workout.continuation?.version ?? workout.continuation?.endedAt
    const canContinue = Boolean(original?.remaining && skillPlanVersion(original) === from)
    if (revisingOnly) {
      if (original?.remaining && canContinue && from !== undefined) {
        const skipped = attemptReport ? original.remaining.blocks.reduce((n, b) => n + b.sets, 0) : skippedRounds
        flushSync(() => dispatch({ type: 'REVISE_SKILL_REMAINDER', sessionId: original.id, from, expectedEpoch: openedEpoch, skipped, remaining }))
        if (!remaining && !attemptReport && workout.request?.gymAfter?.personal && !isPainSafe(workout) && original.sets.some((s) => s.value > 0)) {
          rememberNextBlock({ ...workout.request.gymAfter, openerSessionId: original.id }, savedAt, original.id)
        }
        pushToast(remaining ? 'Skipped rounds saved.' : 'Workout closed. Your earlier sets are saved.', 'info')
      } else pushToast('This workout was updated elsewhere. Your saved rounds are current.', 'info')
      clearDraft()
      recorder.release()
      onExit(original?.id)
      return
    }
    const lead: SkillId = workout.skills?.[0] ?? 'planche'
    // What each other skill was on, and what the coach gave it today.
    const skillNotes = sessionSkillSteps(state)
    for (const skill of Object.keys(skillNotes) as SkillId[]) {
      const meta = workout.skillMeta?.[skill]
      const note = skillNotes[skill]
      if (!meta || !note) continue
      skillNotes[skill] = {
        ...note,
        ...(meta.strategy ? { strategy: meta.strategy } : {}),
        ...(meta.baseTargetSec !== undefined ? { baseTargetSec: meta.baseTargetSec } : {}),
        ...(meta.retest ? { retestOffered: true } : {}),
      }
    }
    let session: Session = {
      id: sessionId,
      // Never 0 in practice — a session cannot reach the summary without
      // leaving the intro — but a real timestamp beats an epoch date if it is.
      startedAt: startedAtRef.current || endedAt,
      endedAt,
      ...(pausedMsRef.current > 0 ? { pausedMs: pausedMsRef.current } : {}),
      savedAt,
      ...(workout.request?.placeId ? { placeId: workout.request.placeId } : {}),
      workoutName: workout.name,
      workoutKind: workout.kind,
      stepId: state.stepId,
      sets: logs,
      rpe,
      notes: notes.trim() || undefined,
      strategy: workout.strategy,
      checkIn: checkIn ?? undefined,
      // Skipped or unstarted work is not adherence; only what was done is here.
      completion: partial ? 'partial' : 'full',
      ...(remaining ? { remaining } : {}),
      plannedRounds: totalSets,
      plannedMainRounds: plannedMainRounds(workout.blocks),
      ...(skippedRounds ? { skippedRounds } : {}),
      ...(workout.baseTargetSec !== undefined ? { baseTargetSec: workout.baseTargetSec } : {}),
      // The top-level re-test flag is the planche's; another skill's is in its own notes.
      ...(workout.blocks.some((b) => b.retest && (b.skill ?? workout.skills?.[0] ?? 'planche') === 'planche')
        ? { retestOffered: true }
        : {}),
      ...(workout.plannedDeload ? { plannedDeload: true } : {}),
      ...(Object.keys(skillNotes).length ? { skills: skillNotes } : {}),
      // What each skill's part turned out to be, so the line-up can tell a
      // full training day from a short dose — read from what was logged, so a
      // session ended early does not record work that was not done.
      ...(workout.kind === 'auto' || workout.kind === 'test'
        ? (() => {
            const roles = rolesTrained(
              workout.lineup?.length ? workout.lineup : [{ skill: lead, role: 'lead' as const }],
              workout.blocks,
              logs,
            )
            return Object.keys(roles).length ? { roles } : {}
          })()
        : {}),
    }
    if (workout.continuation && !canContinue) {
      const existingTimes = new Set(original?.sets.map((set) => set.at))
      const newLogs = logs.filter((set) => !existingTimes.has(set.at))
      if (!newLogs.length && original) {
        clearDraft()
        onExit(original.id)
        return
      }
      session = { ...session, sets: newLogs, remaining: undefined }
      pushToast('The original workout changed in another tab. Your new sets were saved separately.', 'info')
    }
    const part = session
    const { events: raw } = applySession(current, part)
    if (canContinue && original) session = { ...part, id: original.id }
    flushSync(() => dispatch({ type: 'SAVE_SESSION', session, expectedEpoch: openedEpoch, ...(canContinue ? { resumeFrom: from } : {}) }))
    const next = getState()
    session = next.sessions.find((s) => s.id === session.id) ?? session
    // The coach reacts to every finished session, whatever kind it was — read
    // as the skill that led it, so a front lever day is debriefed as one.
    const atSupport = { source: workout.kind, ...workout.request, surface }
    const before = skillView(withRequestKit(current, atSupport, savedAt), lead)
    const after = skillView(withRequestKit(next, atSupport, savedAt), lead)
    const viewed = after.sessions.find((s) => s.id === session.id) ?? session
    const prescribed = workout.blocks.find((b) => b.section === 'main' && b.exerciseId === STEP_BY_ID[before.stepId]?.keyExerciseId && b.role === 'skill')?.target
    const targets = prescribed?.kind === 'hold' && after.stepId === before.stepId && !session.remaining
      ? { before: viewed.baseTargetSec ?? prescribed.sec, after: adaptiveTarget(after, after.stepId, savedAt), base: true } : undefined
    setDebrief(debriefSession(before, after, viewed, targets))
    // First-ever values on accessories are technically PRs but not worth a
    // party — celebrate improvements, plus any first number on a skill line.
    const ev: SessionEvents = {
      ...raw,
      prs: raw.prs.filter((p) => p.previous !== undefined || isSkillHold(EXERCISE_BY_ID[p.exerciseId])),
    }
    // Compare against the last run of this same workout — but not a partial
    // one: stopping early is not "down" on the full version.
    const skillHolds = (s: Session) => s.sets.filter((x) => x.kind === 'hold' && x.section !== 'warmup' &&
      x.section !== 'cooldown' && isSkillHold(EXERCISE_BY_ID[x.exerciseId]))
    const sameWork = (current: SetLog[], previous: SetLog[]) => current.length && current.length === previous.length &&
      current.every((s, i) => s.exerciseId === previous[i].exerciseId && s.side === previous[i].side &&
        s.surface === previous[i].surface && s.assist === previous[i].assist && s.assistNote === previous[i].assistNote &&
        s.light === previous[i].light)
    const holdName = workout.skills && workout.skills.length === 1 ? SKILLS[lead].holdName : 'skill'
    const prevSame = [...state.sessions]
      .filter((s) => s.workoutName === workout.name && s.completion !== 'partial')
      .sort((a, b) => b.startedAt - a.startedAt)[0]
    const holds = skillHolds(session)
    const priorHolds = prevSame ? skillHolds(prevSame) : []
    if (prevSame && !partial && sameWork(holds, priorHolds)) {
      const seconds = (sets: SetLog[]) => Math.round(sets.reduce((t, x) => t + x.value, 0))
      const delta = seconds(holds) - seconds(priorHolds)
      setInsight({
        delta,
        label:
          delta === 0 ? `Same ${holdName} hold time as your last ${workout.name}` : delta > 0
            ? `+${delta}s ${holdName} hold time vs your last ${workout.name}`
            : `${delta}s ${holdName} hold time vs last time — down days are part of it`,
      })
    } else if (prevSame && !partial && workout.kind === 'template' && !holds.length && !priorHolds.length) {
      const work = (s: Session) => s.sets.filter((x) => x.kind === 'reps' && x.section !== 'warmup' && x.section !== 'cooldown')
      const current = work(session)
      const previous = work(prevSame)
      if (sameWork(current, previous)) {
        const delta = current.reduce((n, s, i) => n + s.value - previous[i].value, 0)
        const change = delta === 0 ? 'Same rep count' : (delta > 0 ? '+' : '') + delta + (Math.abs(delta) === 1 ? ' rep' : ' reps')
        setInsight({ delta, label: change + ' vs your last ' + workout.name })
      }
    }
    const rungs = rungsOpenedBy(current, part)
    setRungsOpened(rungs)
    savedSessionIdRef.current = session.id
    const nextGym = workout.request?.gymAfter
    if (nextGym && !attemptReport && !session.remaining && !isPainSafe(workout) &&
      (nextGym.personal ? session.sets.some((s) => s.value > 0) : countsSkillDay(session))) {
      rememberNextBlock(nextGym.personal ? { ...nextGym, openerSessionId: session.id } : nextGym, savedAt, session.id)
    }
    clearDraft()
    setEvents(ev)
    setSavedSession(session)
    setConfirmExit(false)
    setPhase('celebrate')
    sfx.done()
    // A session with a pain report in it is not one to throw confetti over,
    // whatever else it logged.
    if (attemptReport || painReportedIn(next, session)) return
    if (ev.unlockedStep) confetti(2)
    else if (ev.prs.length > 0 || rungs.length > 0) confetti(1)
  }, [workout, state, logs, rpe, notes, dispatch, getState, onExit, checkIn, finishedEarly, totalSets, blockLogAts, blockAt, attemptReport, skippedByBlock, skippedRounds, practiceBySide, canEdit, sessionId, openedEpoch, revisingOnly, recorder, reviewOlderMaximum, surface, cameraChoice, cameraOn, autoAnalyze])

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      // A layer is on top: let it own the keyboard, or Escape would also open
      // the exit prompt and Space would start a set behind the overlay.
      if (showCheckIn || showDemo || showRpeHelp || confirmExit || reviewOpen || problemReportOpen || liveReportOpen) return
      // A focused control owns its own Space (activating a button, play/pause
      // on a focused video). Escape and "skip rest" are not keys a button owns.
      if (
        e.target instanceof HTMLElement &&
        e.target.closest(
          'button, a, select, video, audio, [role="switch"], [role="button"], [role="slider"], [contenteditable]',
        ) &&
        e.code === 'Space'
      ) {
        return
      }
      if (e.code === 'Space') {
        e.preventDefault()
        // Every Space action is a one-shot phase transition, so at most one may
        // run per phase. The claim is taken synchronously and cleared when the
        // phase actually changes.
        if (e.repeat || spaceClaimRef.current === phase) return
        if (phase === 'ready' && (startWaitsForCamera || pendingHere)) return
        spaceClaimRef.current = phase
        if (phase === 'intro') startSession()
        else if (phase === 'ready') beginSet(wantsFilm && cameraLive)
        else if (phase === 'hold') stopHold()
        else if (phase === 'reps') logReps(pendingReps)
      } else if (e.key.toLowerCase() === 's' && phase === 'rest') {
        setRestEnd(Date.now())
      } else if (e.key === 'Escape' && phase !== 'celebrate') {
        requestExit()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    phase,
    beginSet,
    stopHold,
    logReps,
    pendingReps,
    showCheckIn,
    showDemo,
    showRpeHelp,
    confirmExit,
    reviewOpen,
    problemReportOpen,
    liveReportOpen,
    startSession,
    startWaitsForCamera,
    pendingHere,
    wantsFilm,
    cameraLive,
    requestExit,
  ])

  const trainingEnd = endedAtRef.current || now
  const sessionElapsed = startedAtRef.current
    ? Math.max(0, (trainingEnd - startedAtRef.current - pausedMsRef.current) / 1000)
    : 0
  const lastLog = logs[logs.length - 1]

  // The same rule as Progress and the week's tile: main and strength holds,
  // not warm-up drills or stretches (see lib/progressTotals).
  const holdSecTotal = skillHoldSecOf(logs)
  const layerOpen = showCheckIn || showDemo || showRpeHelp || confirmExit || reviewOpen || problemReportOpen || liveReportOpen

  // ————— Render helpers —————

  const header = (
    <div className="flex items-center justify-between gap-3 px-5 pt-[max(env(safe-area-inset-top),20px)] sm:px-8">
      <div className="min-w-0">
        <div className="truncate font-display text-body font-semibold text-ink">{workout.name}</div>
        <div className="flex flex-wrap items-center gap-x-2 text-footnote text-ink3 tnum">
          <span>
            {doneSets}/{totalSets} sets · {fmtClock(sessionElapsed)}
          </span>
          {phase === 'summary' ? (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 text-caption font-semibold text-accent-text">
              Not saved yet
            </span>
          ) : null}
        </div>
      </div>
      {['ready', 'lead', 'hold', 'reps'].includes(phase) && <button
        className="ml-auto min-h-11 shrink-0 rounded-full border border-line bg-surface px-3 text-footnote font-medium text-ink2"
        onClick={() => {
          if (phase === 'hold') stopHold()
          if (phase === 'lead') cancelLead()
          if (phase === 'reps' && filmAttemptRef.current) {
            filmAttemptRef.current = false
            recordingRef.current = null
            void recorder.stop()
            setRepFilming('lost')
          }
          setLiveReportOpen(true)
        }}
      >{phase === 'hold' ? 'Stop & report pain' : 'Something hurts'}</button>}
      <button
        onClick={requestExit}
        aria-label={phase === 'celebrate' ? 'Close' : 'Exit session'}
        className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-surface text-ink2 hover:text-ink"
      >
        <Icon name="x" size={17} />
      </button>
    </div>
  )

  const progressBar = (
    <div className="mx-5 mt-3 h-1 overflow-hidden rounded-full bg-line sm:mx-8">
      <div
        className="h-full rounded-full bg-accent transition-all duration-500"
        style={{ width: `${(doneSets / Math.max(1, totalSets)) * 100}%` }}
      />
    </div>
  )

  /** The interrupted-hold card, on Ready for its own set and on the summary when still pending. */
  const interruptedRound = interruptedAt.current
  const interruptedBlock = interruptedRound ? workout.blocks[interruptedRound.bi] : undefined
  const interruptedExercise = interruptedBlock && EXERCISE_BY_ID[interruptedBlock.exerciseId]
  const interruptedSide = interruptedRound && interruptedExercise?.perSide ? interruptedRound.side ?? sideFor(interruptedRound.si, interruptedBlock) : undefined
  const interruptedCard = (where: 'ready' | 'summary') =>
    interrupted !== null ? (
      <section aria-labelledby="interrupted-hold-title" className="mx-auto mt-3 max-w-sm rounded-inner border border-accent/30 bg-accent-soft p-4 text-left">
        <h2 ref={interruptionHeading} tabIndex={-1} id="interrupted-hold-title" aria-describedby="interrupted-hold-time" className="text-footnote font-semibold text-ink">Your last hold was interrupted</h2>
        <p id="interrupted-hold-time" className="mt-0.5 text-footnote leading-relaxed text-ink2">
          {interruptedExercise ? `${interruptedExercise.name}${interruptedSide ? ` · ${interruptedSide} side` : ''}. ` : ''}The app was hidden mid-set
          {interruptedRaw !== null ? (
            <>
              {' '}
              at <span className="font-semibold text-ink tnum">{fmtHold(interruptedRaw)}</span> on the timer
            </>
          ) : null}
          . Logging it counts <span className="font-semibold text-ink tnum">{fmtHold(interrupted)}</span>
          {interruptedRaw !== null && interruptedRaw - interrupted > 0.05
            ? ' — the same allowance as stopping it yourself, because the moment you left the position is not known'
            : ''}
          .
        </p>
        <div className="mt-2.5 flex gap-2">
          <Button
            onClick={logInterrupted}
            className="min-h-11 flex-1 "
          >
            Log {fmtHold(interrupted)}
          </Button>
          <button
            onClick={clearInterrupted}
            className="min-h-11 flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-footnote font-medium text-ink2 hover:text-ink"
          >
            {where === 'ready' ? 'Redo the set' : 'Leave it out'}
          </button>
        </div>
      </section>
    ) : null

  const formRowFor = (log: SetLog, rest: boolean) => {
    const video = videoIntervalOf(log)
    const counted = countedClipWindow(log)
    // A hold stopped at its call is checked up to its target, so the camera can
    // confirm the position lasted to the call — or see that it did not. Credit
    // still never exceeds the logged value.
    const analysedSec =
      log.calledAtTarget && log.timing?.method !== 'video'
        ? Math.max(counted.lengthSec, log.target - (log.recordingOffsetSec ?? 0))
        : counted.lengthSec
    return (
      <FormCheckRow
        key={`form-${log.at}`}
        clipKey={log.clipKey ?? log.form?.clipKey ?? null}
        exerciseId={log.exerciseId}
        creditedHoldSec={log.value}
        set={log}
        // A video-timed hold is analysed over exactly its marked stretch; a
        // stopwatch hold from the clip's start, less any late recording start.
        analysisWindowSec={analysedSec}
        analysisWindowStartSec={counted.startSec}
        videoInterval={video}
        onVideoInterval={(interval) => applyVideoInterval(log.at, interval)}
        value={log.form}
        autoRun={autoAnalyze}
        restReportAction={rest}
        onReportOpenChange={setProblemReportOpen}
        onReviewOpenChange={setReviewOpen}
        onSelfCheckOpenChange={rest ? setSelfCheckOpen : undefined}
        onHuman={(review) => applyHuman(log.at, review)}
        onModel={(reading) => applyModel(log.at, reading)}
        onBusyChange={onBusyChange}
        // The summary lists sets below other sets' lines; "that set" there
        // read as whichever line sat just above it.
        {...(rest
          ? {}
          : { setLabel: ratedSetLabel(log, logs, EXERCISE_BY_ID[log.exerciseId]?.name.toLowerCase() ?? 'hold') })}
      />
    )
  }

  /** The replay review of a filmed rep set on a rung; nothing when the set has no clip to check. */
  const repRowFor = (log: SetLog, rest: boolean) => {
    const clipKey = log.clipKey ?? log.form?.clipKey ?? null
    const pending = pendingRepClips.has(log.at)
    if (!clipKey && !pending) return null
    const status = rungInPlay(state, log.exerciseId, log)
    if (!status && pullReplayFrame(log.exerciseId)) {
      const ex = EXERCISE_BY_ID[log.exerciseId]
      return <div key={log.at} className="mt-4 rounded-inner border border-line bg-surface p-3 text-left">
        <h3 className="mb-2 text-body font-semibold">{ex.name} replay · {log.value} {log.value === 1 ? 'rep' : 'reps'}</h3>
        {clipKey ? <ClipPlayer clipKey={clipKey} label={ex.name + ' replay'} className="h-48 w-full rounded-inner"
          onReviewOpenChange={setReviewOpen} /> : <p role="status">Saving clip…</p>}
        <p className="mt-2 text-footnote text-ink2">{ex.cues.join(' · ')}</p>
      </div>
    }
    if (!status) return null
    const outcome = rungOutcome(status, log.value)
    const name = EXERCISE_BY_ID[log.exerciseId]?.name.toLowerCase() ?? 'rep'
    return (
      <RepReviewRow
        key={`reps-${log.at}`}
        clipKey={clipKey}
        clipPending={pending}
        exerciseId={log.exerciseId}
        rung={status.rung}
        count={log.value}
        outcome={outcome}
        waitsFor={outcome === 'waits' && status.next?.needsStep ? STEP_BY_ID[status.next.needsStep].name : undefined}
        value={log.form}
        canLower={rest}
        onHuman={(review) => applyHuman(log.at, review)}
        onReviewOpenChange={setReviewOpen}
        {...(rest ? {} : { setLabel: log.value === 1 ? `your ${name}` : `your ${log.value} ${name}s` })}
      />
    )
  }

  const supportPlace = state.gym?.locations.find((place) => place.id === workout.request?.placeId)
  const handSupport = <div className="mt-3 text-footnote text-ink2">
    <span className="font-semibold">Hand support{supportPlace ? ` at ${supportPlace.name}` : ''}</span>
    {kit.includes('parallettes') ? <div className="mt-1 flex justify-center">
      <div className="inline-flex overflow-hidden rounded-control border border-line" role="group" aria-label="Training surface">
        {TRAINING_SURFACES.filter((option) => option.id === 'parallettes' || kit.includes('floor')).map((option) => <button
          key={option.id} aria-pressed={surface === option.id} disabled={pendingHere}
          onClick={() => chooseSupport({ surface: option.id, index: bi, started: phase !== 'intro', inBlock: si > 0,
            firstSide: perSide && si > 0 ? sideFor(0, block) : undefined })}
          className={`min-h-11 px-3.5 py-1.5 font-semibold transition ${surface === option.id ? 'bg-accent text-on-accent' : 'bg-surface text-ink2 hover:text-ink'}`}>
          {option.label}
        </button>)}
      </div>
    </div> : <span> · {surfaceLabel(surface)}</span>}
  </div>

  function body() {
    if (phase === 'intro') {
      // A routine can return to a hold after strength work. Keep the preview in playback order.
      const sections: Block[][] = []
      for (const b of workout.blocks) {
        const previous = sections.at(-1)
        if (previous?.[0].section === b.section) previous.push(b)
        else sections.push([b])
      }
      const primaryTarget = primaryTargetBlock(workout)
      const primaryExercise = primaryTarget ? EXERCISE_BY_ID[primaryTarget.exerciseId] : undefined
      // Say up front that filming happens — it only appears once the main
      // work starts, which is several sets in and easy to be surprised by.
      const filmedBlocks = workout.blocks.filter((b) => b.section === 'main' && isFilmable(b.exerciseId))
      const willFilm = cameraOn && recorder.supported && filmedBlocks.length > 0
      // The camera positions this session needs, in the order they come up.
      const filmingViews = [...new Set(filmedBlocks.map((b) => postureFor(b.exerciseId)))]
      // More than one position: a row per skill, named, in the running order.
      // The placements were once joined into one paragraph — "Put the phone
      // directly beside you, low, standing upright. Put the phone directly
      // beside you." — with nothing to say which sentence was whose.
      const filmedOwner = (b: Block) => b.skill ?? skillOfExercise(b.exerciseId)
      const filmingRows =
        filmingViews.length > 1
          ? [...new Set(filmedBlocks.map(filmedOwner))].map((owner) => {
              const own = filmedBlocks.filter((b) => filmedOwner(b) === owner)
              const views = [...new Set(own.map((b) => postureFor(b.exerciseId)))]
              const holdsFilmedAs = (view: Posture) =>
                [
                  ...new Set(
                    own
                      .filter((b) => postureFor(b.exerciseId) === view)
                      .map((b) => EXERCISE_BY_ID[b.exerciseId]?.name ?? b.exerciseId),
                  ),
                ].join(', ')
              return {
                label: owner ? SKILLS[owner].name : 'Other holds',
                // One skill filmed from two places says which hold is which.
                lines: views.map((view) =>
                  views.length > 1 ? `${holdsFilmedAs(view)}: ${FILMING[view].intro}` : FILMING[view].intro,
                ),
              }
            })
          : []
      // The push-up line's sets are filmed too, for the replay review.
      const filmedRung = workout.blocks.find((b) => b.target.kind === 'reps' && rungInPlay(state, b.exerciseId, b))
      const filmsRung = cameraOn && recorder.supported && filmedRung !== undefined
      const filmsPulls = cameraOn && recorder.supported && workout.blocks.some((b) => b.userPlanned && pullReplayFrame(b.exerciseId))
      const lineup = workout.lineup && workout.lineup.length > 1 ? workout.lineup : undefined
      const mixed = (workout.skills?.length ?? 1) > 1
      const requested =
        workout.request?.minutes ?? (workout.kind === 'auto' ? state.settings.sessionMinutes : undefined)
      const overBudget = requested !== undefined && workout.minutes > requested + 1
      return (
        <div className="mx-auto w-full max-w-lg px-5 pb-10">
          <div className="mt-4 rounded-card border border-line bg-surface p-4">
            <div className="flex items-baseline justify-between gap-3">
              <div className="text-footnote font-medium uppercase tracking-wide text-ink3">Up next</div>
              <div className="text-footnote text-ink3 tnum">About {workout.minutes} min</div>
            </div>
            <h1 className="mt-1 font-display text-title1 font-bold text-ink">{workout.name}</h1>
            <p className="mt-1.5 text-body leading-relaxed text-ink2">{workout.focus}</p>
            {workout.purpose && workout.purpose !== workout.focus ? (
              <p className="mt-1 text-footnote leading-relaxed text-ink3">
                <span className="font-semibold text-ink2">Why today:</span> {workout.purpose}
              </p>
            ) : null}
            {overBudget ? (
              <p className="mt-2 rounded-control bg-raised px-3 py-2 text-footnote leading-relaxed text-ink2">
                You asked for about {requested} min. Under the current rules this plan's minimum runs about{' '}
                {workout.minutes} — it keeps the working sets rather than cutting them to fit.
              </p>
            ) : null}
            {workout.adjustments?.length ? (
              <div className="mt-3 rounded-inner border border-accent/30 bg-accent-soft px-4 py-3">
                <div className="text-caption font-bold uppercase tracking-wider text-accent-text">Adjusted for today</div>
                <ul className="mt-1 space-y-1 text-footnote leading-relaxed text-ink">
                  {workout.adjustments.slice(0, 3).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {workout.adjustments.length > 3 ? (
                  // A first session with several skills can carry six or
                  // seven of these; all of them matter, but not above the
                  // button that starts the session.
                  <details className="mt-1">
                    <summary className="cursor-pointer py-1 text-footnote font-semibold text-accent-text">
                      {workout.adjustments.length - 3} more
                    </summary>
                    <ul className="mt-1 space-y-1 text-footnote leading-relaxed text-ink">
                      {workout.adjustments.slice(3).map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            ) : null}
            {lineup ? (
              <div className="mt-3 rounded-inner border border-line bg-raised px-4 py-3">
                <div className="text-caption font-bold uppercase tracking-wider text-ink3">Today's skills</div>
                <ul className="mt-1.5 space-y-2">
                  {lineup.map((entry) => (
                    <li key={entry.skill} className="text-footnote leading-relaxed text-ink2">
                      <span className="font-semibold text-ink">{SKILLS[entry.skill].name}</span>
                      <span className="ml-1.5 rounded-full bg-surface px-2 py-0.5 text-caption font-semibold uppercase tracking-wide text-ink3">
                        {LINEUP_ROLE_LABEL[entry.role]}
                      </span>
                      <span className="mt-0.5 block">{entry.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {primaryTarget && primaryExercise ? (
              <MainTarget
                name={primaryExercise.name}
                target={describeTarget(primaryTarget)}
                detail={describeBlock(primaryTarget)}
              />
            ) : null}
            {workout.blocks.some((b) => b.section === 'main' && isSurfaceAware(EXERCISE_BY_ID[b.exerciseId])) && handSupport}
            {willFilm ? (
              <div className="mt-3 flex items-start gap-2.5 rounded-inner border border-line bg-raised px-4 py-3 text-left">
                <Icon name="monitor" size={16} className="mt-0.5 shrink-0 text-accent-text" />
                <div className="min-w-0">
                  <div className="text-footnote font-medium text-ink">
                    {filmingViews.length === 1
                      ? `${filmingViews[0] === 'flag' ? 'Front-view' : 'Side-view'} camera check on main sets`
                      : 'Camera check on main sets'}
                  </div>
                  {filmingRows.length ? (
                    <ul className="mt-1.5 space-y-1.5">
                      {filmingRows.map((row) => (
                        <li key={row.label} className="text-footnote leading-relaxed text-ink2">
                          <span className="block font-semibold text-ink">{row.label}</span>
                          {row.lines.map((line) => (
                            <span key={line} className="block">
                              {line}
                            </span>
                          ))}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <p className={`${filmingRows.length ? 'mt-1.5' : 'mt-0.5'} text-footnote leading-relaxed text-ink2`}>
                    {filmingRows.length
                      ? 'Each set says where the phone goes before it starts.'
                      : FILMING[filmingViews[0]].intro}{' '}
                    Filming starts only once the camera is actually live — if it cannot open, the set runs on the timer
                    and says so.
                  </p>
                </div>
              </div>
            ) : null}
            {filmsPulls && <p className="mt-3 rounded-inner border border-line bg-raised p-3 text-footnote text-ink2">
              Film your pulls side-on with your hands and feet visible. Recording runs from Begin set to Log. Review the replay yourself and enter your own rep count.
            </p>}
            {filmsRung ? (
              <div className="mt-3 flex items-start gap-2.5 rounded-inner border border-line bg-raised px-4 py-3 text-left">
                <Icon name="monitor" size={16} className="mt-0.5 shrink-0 text-accent-text" />
                <div>
                  <div className="text-footnote font-medium text-ink">
                    Your {EXERCISE_BY_ID[filmedRung.exerciseId]?.name.toLowerCase() ?? 'push-up'} sets are filmed too
                  </div>
                  <p className="mt-0.5 text-footnote leading-relaxed text-ink2">
                    The camera does not count reps. You check each set on its replay, and a set you pass is what counts
                    toward the next rung.
                  </p>
                </div>
              </div>
            ) : null}
            {/* The one action of this screen stays in thumb reach. */}
            <div className="sticky bottom-0 z-10 -mx-4 mt-4 bg-surface px-4 pb-[max(env(safe-area-inset-bottom),12px)] pt-3">
              {isPainSafe(workout) && <Button size="lg" className="mb-2 w-full" onClick={() => { if (canEdit()) { endTheDay(); discard() } }}>Rest today and close</Button>}
              <Button size="lg" variant={isPainSafe(workout) ? 'secondary' : 'primary'} onClick={startSession} className="flex w-full items-center justify-center gap-2 ">
                <Icon name="play" size={18} /> {isPainSafe(workout) ? 'Begin optional recovery' : 'Begin session'}
              </Button>
              <div className="mt-2 text-center text-footnote text-ink3">
                Space = start / stop · S = skip rest · Esc = exit
              </div>
            </div>
            <div className="mt-4 space-y-4 border-t border-line pt-4">
              {sections.map((group, index) => (
                <div key={index}>
                  <div className="mb-1.5 text-caption font-semibold uppercase tracking-wide text-ink3">
                    {SECTION_LABEL[group[0].section]}
                  </div>
                  <div className="space-y-1">
                    {group.map((b, i) => {
                        const ex = EXERCISE_BY_ID[b.exerciseId]
                        const label = blockLabel(b)
                        // In a mixed session, say whose work each skill block is.
                        const owner = mixed ? (b.skill ?? skillOfExercise(b.exerciseId)) : undefined
                        return (
                          <div key={i} className="flex items-baseline justify-between gap-3 text-body">
                            <span className="min-w-0 text-ink">
                              {ex.name}
                              {owner && b.section !== 'warmup' && b.section !== 'cooldown' ? (
                                <span className="ml-2 whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-caption font-medium text-ink3">
                                  {SKILLS[owner].short}
                                </span>
                              ) : null}
                              {label ? (
                                <span className="ml-2 whitespace-nowrap rounded-full bg-raised px-2 py-0.5 text-caption font-medium text-ink3">
                                  {label}
                                </span>
                              ) : null}
                            </span>
                            <span className="shrink-0 text-ink2 tnum">{describeBlock(b)}</span>
                          </div>
                        )
                      })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )
    }

    if (phase === 'summary') return summary()
    if (phase === 'celebrate') return celebrate()
    if (!block || !exercise) return null

    if (phase === 'ready') {
      const isHold = exercise.type === 'hold'
      const selfCheck = isHold && block.section === 'main' && !block.light && (!wantsFilm || cameraFailure) ? currentStepForExercise(state, exercise.id) : undefined
      const target = block.target.kind === 'hold' ? `${block.target.sec}s` : `${block.target.reps} reps`
      const filmingThis = wantsFilm && cameraLive
      // Where the phone goes: the judged view for a hold, the shape of the rep for a rung.
      const repFrame = rung?.rung.frame ?? pullFrame
      const filming = repFrame ? REP_FILMING[repFrame] : FILMING[postureFor(exercise.id)]
      const filmPosture = pullFrame ? 'hang' : repFrame ? REP_FILMING[repFrame].posture : postureFor(exercise.id)
      return (
        <div className="mx-auto w-full max-w-lg px-5 pb-10 text-center">
          <div className="mt-4 text-footnote font-semibold uppercase tracking-wide text-accent-text">
            {blockLabel(block) ?? SECTION_LABEL[block.section]} · Set {displaySet} of {displayTotal}
          </div>
          <h1 className="mt-1 font-display text-display font-bold text-ink">{exercise.name}</h1>
          {selfCheck && <p className="mx-auto mt-2 max-w-sm text-footnote leading-relaxed text-ink2">
            Form check · {selfCheck.formChecks[0]}. After the hold, rate the shape you kept. Your self-rated practice appears on Path.
          </p>}
          {perSide ? (
            <div className="mt-1.5 inline-flex items-center gap-2 rounded-full bg-accent-soft px-3.5 py-1 text-body font-semibold text-accent-text">
              {side === 'left' ? 'Left side' : 'Right side'}
              <span className="text-caption font-normal text-ink2">
                {si % 2 === 0
                  ? workout.continuation
                    ? 'next side in your saved set'
                    : sidePractice?.firstSide === side
                      ? sidePractice.reason === 'unpaired' ? 'this side was missing last visit' : sidePractice.reason === 'rounds' ? 'fewer recent rounds on this side' : 'shorter holds on this side'
                      : `then you’ll do the ${side === 'left' ? 'right' : 'left'}`
                  : 'second half of this set'}
              </span>
            </div>
          ) : null}
          <div className="mt-3 inline-flex items-center gap-2 rounded-control border border-accent/30 bg-accent-soft px-4 py-2 text-accent-text">
            <Icon name="target" size={16} />
            <span className="text-caption font-bold uppercase tracking-wider">Target</span>
            <span className="text-[18px] font-bold text-ink tnum">
              {target}
              {perSide ? ' this side' : ''}
            </span>
          </div>
          {bestBefore ? (
            <div className="mt-1.5 text-footnote text-ink3 tnum">
              {perSide ? `${side === 'left' ? 'Left' : 'Right'} side ` : ''}{isSurfaceAware(exercise) ? `${surfaceLabel(surface)} ` : ''}best{' '}
              {exercise.type === 'hold' ? fmtHold(bestBefore) : `${bestBefore} reps`}
            </div>
          ) : null}
          {assistedReference && <p className="mt-1.5 text-footnote text-ink3">Last hold with this setup · {fmtHold(assistedReference.value)}</p>}
          {isSurfaceAware(exercise) && handSupport}
          {assistApplies(exercise) ? (
            <SetupRow
              key={exercise.id}
              exerciseName={exercise.name}
              setup={setup}
              onSave={(next) => dispatch({ type: 'SET_SETUP', exerciseId: exercise.id, setup: next })}
            />
          ) : null}
          {figureFor(exercise.id) ? (
            <Figure step={figureFor(exercise.id)!} className="mx-auto mt-2 h-36 w-44 text-ink" />
          ) : (
            <div className="mt-6" />
          )}
          {pendingHere ? interruptedCard('ready') : null}
          <div className="mx-auto mt-2 max-w-sm divide-y divide-line overflow-hidden rounded-card border border-line bg-surface text-left empty:hidden">
            {exercise.cues.slice(0, 3).map((c) => (
              <div key={c} className="px-4 py-3 text-footnote text-ink2">
                {c}
              </div>
            ))}
            {block.note ? (
              <div className="bg-accent-soft px-4 py-3 text-footnote text-ink">
                {block.note}
              </div>
            ) : null}
          </div>
          {filmable && cameraOn && !recorder.supported && (
            <p role="status" className="mx-auto mt-3 max-w-sm text-footnote text-ink2">This browser can’t record video. You can still time holds and log reps.</p>
          )}
          {filmable && recorder.supported ? (
            <div className="mx-auto mt-3 w-full max-w-sm">
              <div className="flex items-center justify-between gap-3 rounded-card border border-line bg-surface py-1 pl-4 pr-1">
                <span className="flex min-w-0 items-center gap-2 text-left text-footnote text-ink2" role="status">
                  <Icon name="monitor" size={15} className={filmingThis ? 'shrink-0 text-accent-text' : 'shrink-0 text-ink3'} />
                  {!cameraOn
                    ? rung
                      ? 'Camera off — this set cannot count toward the next rung'
                      : pullFrame ? 'Camera off · Log reps manually' : 'Camera off — this set is timed only'
                    : filmingThis
                      ? 'Camera live — this set will be filmed'
                      : cameraFailure
                        ? 'Camera not available'
                        : 'Opening the camera…'}
                </span>
                <button
                  onClick={() => {
                    const next = !cameraOn
                    setCameraOn(next)
                    if (next) void recorder.prepare()
                    else recorder.release()
                  }}
                  role="switch"
                  aria-checked={cameraOn}
                  aria-label="Film this set"
                  className="flex h-11 w-14 shrink-0 items-center justify-center"
                >
                  <span className={`relative block h-6 w-11 rounded-full transition ${cameraOn ? 'bg-accent' : 'bg-line-strong'}`}>
                    <span
                      className={`absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-all ${cameraOn ? 'left-6' : 'left-1'}`}
                    />
                  </span>
                </button>
              </div>
              {cameraOn && !cameraFailure ? (
                // The box takes the camera's real shape rather than forcing
                // 16:9, and follows it when the phone is turned — the preview
                // exists to show what will actually be in the clip.
                <div
                  className="relative mt-2 w-full overflow-hidden rounded-inner border border-line bg-black"
                  style={{ aspectRatio: recorder.frame ? recorder.frame.width / recorder.frame.height : 16 / 9 }}
                >
                  <video ref={recorder.previewRef} muted playsInline className="h-full w-full object-cover" />
                  <div className="pointer-events-none absolute inset-[8%] rounded-control border border-dashed border-accent/70" />
                  <div className="pointer-events-none absolute inset-x-[8%] top-1/2 h-px bg-accent/60" />
                  {/* Live "can the camera actually see you" check. Deliberately
                      not gated on autoAnalyze: bad placement is the top reason
                      a clip comes back ungradeable, for everyone who films.
                      FramingCheck's own model-ready guard still prevents any
                      unwanted model download. */}
                  <FramingCheck
                    videoRef={recorder.videoRef}
                    active={recorder.status === 'live'}
                    posture={filmPosture}
                    onFloorChange={(floor) => setPreviewOnItsSide(floor === 'left' || floor === 'right')}
                  />
                  {!cameraLive ? (
                    <div className="absolute inset-0 grid place-items-center text-footnote text-white/80">
                      Opening the camera…
                    </div>
                  ) : null}
                  <div className="absolute inset-x-0 bottom-0 bg-black/55 px-3 py-1.5 text-caption text-white/85">
                    {filming.box}
                  </div>
                </div>
              ) : null}
              {cameraOn && cameraLive ? (
                <div className="mt-1.5 flex items-center justify-between gap-3">
                  <span className="text-left text-footnote text-ink3">
                    {recorder.lens === 'ultra-wide'
                      ? 'Ultra-wide (0.5×) lens in use'
                      : recorder.lens === 'standard'
                        ? recorder.wide
                          ? 'Standard lens — no ultra-wide found'
                          : 'Standard lens'
                        : 'Lens not reported by this device'}
                    {recorder.frame ? ` · ${recorder.frame.width}×${recorder.frame.height}` : ''}
                  </span>
                  <button
                    onClick={() => recorder.setWide(!recorder.wide)}
                    aria-pressed={recorder.wide}
                    className={`min-h-11 shrink-0 rounded-lg border px-2.5 py-1 text-caption font-semibold transition ${
                      recorder.wide ? 'border-accent/40 bg-accent-soft text-accent-text' : 'border-line bg-raised text-ink2'
                    }`}
                  >
                    Prefer 0.5×
                  </button>
                </div>
              ) : null}
              {cameraOn &&
              cameraLive &&
              (filming.turn === 'landscape'
                ? recorder.portrait && !previewOnItsSide
                : // A tall shape wants the phone upright: a landscape frame, or
                  // an upright one whose scene is lying on its side, is turned.
                  recorder.frame !== undefined && (!recorder.portrait || previewOnItsSide)) ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-left text-footnote leading-relaxed text-accent-text">
                  <Icon name="rotate" size={14} className="mt-0.5 shrink-0" />
                  {filming.turn === 'landscape' ? 'Turn the phone on its side. ' : 'Stand the phone upright. '}
                  {filming.turnWhy}
                </p>
              ) : null}
              {cameraOn && cameraFailure ? (
                <div
                  className="mt-1.5 rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-left text-footnote leading-relaxed text-ink"
                  role="alert"
                >
                  <p>{cameraFailure}</p>
                  {recorder.status !== 'unsupported' ? (
                    <button
                      onClick={() => void recorder.prepare()}
                      className="mt-1.5 min-h-11 rounded-lg border border-line bg-surface px-3 py-1 text-footnote font-semibold text-ink hover:border-line-strong"
                    >
                      Try the camera again
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {/* Bare text buttons measured 20px tall, under the 24px minimum, on
              the one screen where taps are one-handed and mid-workout. The
              padding buys a real target without changing how the row looks. */}
          <div className="mt-4 flex flex-wrap justify-center gap-x-4 text-footnote">
            <button onClick={() => setShowDemo(true)} className="inline-flex min-h-11 items-center px-2 text-accent-text underline-offset-2 hover:underline">
              How do I do this?
            </button>
            <button onClick={skipSet} disabled={pendingHere} className="inline-flex min-h-11 items-center px-2 text-ink3 underline-offset-2 hover:text-ink hover:underline disabled:opacity-50">
              {perSide && si % 2 === 0 ? 'Skip this pair' : 'Skip set'}
            </button>
            <button onClick={skipBlock} disabled={pendingHere} className="inline-flex min-h-11 items-center px-2 text-ink3 underline-offset-2 hover:text-ink hover:underline disabled:opacity-50">
              Skip exercise
            </button>
          </div>
          {/* The one action this screen exists for stays on screen: the cues
              and camera block used to push it below the fold on a phone. */}
          <div className="sticky bottom-0 z-10 mx-auto mt-3 w-full max-w-sm bg-bg/85 pb-[max(env(safe-area-inset-bottom),14px)] pt-3 backdrop-blur-sm">
            <Button size="lg"
              onClick={() => beginSet(filmingThis)}
              disabled={startWaitsForCamera || pendingHere}
              className="inline-flex w-full items-center justify-center gap-2 disabled:cursor-wait disabled:opacity-60"
            >
              <Icon name="play" size={18} />
              {startWaitsForCamera
                ? 'Waiting for the camera…'
                : !isHold
                  ? wantsFilm && !cameraLive
                    ? 'Begin set without filming'
                    : 'Begin set'
                  : wantsFilm && !cameraLive
                    ? `Start without filming · ${leadSec}s lead-in`
                    : `Start · ${leadSec}s lead-in`}
            </Button>
            {startWaitsForCamera ? (
              <button
                onClick={() => beginSet(false)}
                className="mx-auto mt-1 block px-2 py-2 text-footnote font-medium text-ink2 underline-offset-2 hover:text-ink hover:underline"
              >
                Start without filming
              </button>
            ) : null}
          </div>
        </div>
      )
    }

    if (phase === 'lead') {
      const n = Math.ceil(leadRemaining)
      const target = block.target.kind === 'hold' ? `${block.target.sec}s` : `${block.target.reps} reps`
      return (
        <div className="mx-auto flex w-full max-w-lg flex-col items-center px-5 pb-10 text-center">
          <div className="mt-6 text-body font-medium uppercase tracking-wide text-ink2">Get into position</div>
          <div className="relative mt-2 grid h-56 w-56 place-items-center">
            <div key={n} className="font-timer relative text-[130px] leading-none text-accent-text animate-pop-num">
              {n}
            </div>
          </div>
          <div className="text-body font-medium text-ink2">{exercise.name}</div>
          <div className="mt-2 inline-flex items-center gap-2 rounded-control border border-accent/30 bg-accent-soft px-3.5 py-2 text-body font-semibold text-ink">
            <Icon name="target" size={15} className="text-accent-text" /> Target {target}
            {perSide ? ` · ${side === 'left' ? 'left' : 'right'} side` : ''}
          </div>
          {wantsFilm ? (
            <div className="mt-2 text-footnote text-ink3">
              {filmAttemptRef.current ? 'Filming starts at Go.' : 'Timer only — this set is not being filmed.'}
            </div>
          ) : null}
          <div className="mt-8 flex gap-2.5">
            <button
              onClick={() => setLeadEnd(Date.now())}
              className="min-h-11 rounded-control border border-line bg-surface px-5 py-2.5 text-body font-medium text-ink2 hover:text-ink"
            >
              Skip lead-in
            </button>
            <button
              onClick={cancelLead}
              className="min-h-11 rounded-control border border-line bg-surface px-5 py-2.5 text-body font-medium text-ink3 hover:text-ink"
            >
              Cancel
            </button>
          </div>
        </div>
      )
    }

    if (phase === 'hold') {
      const target = block.target.kind === 'hold' ? block.target.sec : 0
      const overTarget = cues.targetReached
      const isPr = cues.pr
      return (
        <div className="mx-auto flex w-full max-w-lg flex-col items-center px-5 text-center">
          <div className="mt-2 text-body font-medium text-ink2">
            {exercise.name} · Set {displaySet}/{displayTotal}
            {perSide ? ` · ${side === 'left' ? 'Left' : 'Right'}` : ''}
          </div>
          {filmAttemptRef.current ? (
            <div className="mt-1 inline-flex items-center gap-1.5 text-caption font-medium text-danger-text">
              <span className="h-2 w-2 rounded-full bg-danger" aria-hidden="true" /> Filming
              {liveCue === 'watching' ? <span className="text-ink3">· live elbow cue on</span> : null}
            </div>
          ) : null}
          {liveCue === 'cued' ? (
            <div className="mt-1.5 rounded-full bg-accent-soft px-3 py-1 text-footnote font-semibold text-accent-text" role="status">
              Elbows softening — lock them
            </div>
          ) : null}
          <div className="relative mt-4">
            <ProgressRing
              value={Math.min(1, cues.towardSec / Math.max(1, target))}
              size={ringSize}
              stroke={ringSize > 220 ? 13 : 10}
              glow
              color={isPr || overTarget ? 'var(--t-ok)' : undefined}
              className="relative"
            >
              <div>
                <div
                  className={`font-timer leading-none ${isPr || overTarget ? 'text-ok-text' : 'text-ink'}`}
                  style={{ fontSize: Math.round(ringSize * 0.25) }}
                >
                  {holdElapsed.toFixed(1)}
                </div>
                <div className="mt-1.5 text-body font-semibold">
                  {/* "Exit" only once the target is held: before it, a new best
                      is news, not an instruction to come down. */}
                  {isPr && (overTarget || target === 0) ? (
                    <span className="text-ok-text">PR secured — exit under control</span>
                  ) : overTarget ? (
                    <span className="text-ok-text">target reached — stop while clean</span>
                  ) : isPr ? (
                    <span className="text-ok-text tnum">new best — target {target}s</span>
                  ) : (
                    <span className="text-ink3 tnum">target {target}s</span>
                  )}
                </div>
                {latency > 0 ? (
                  <div className="mt-0.5 text-caption text-ink3 tnum">
                    {creditedWhileHolding(
                      holdCredited,
                      latency,
                      exercise && isMainProgressionHold(exercise.id) && walkedBack ? 'walk-back' : 'reaction',
                      state.settings.walkBackSec !== undefined,
                    )}
                  </div>
                ) : null}
              </div>
            </ProgressRing>
          </div>
          {/* Sticky so it stays reachable on a short screen held sideways. */}
          <div className="sticky bottom-0 z-10 mt-6 w-full max-w-sm bg-bg/80 pb-[max(env(safe-area-inset-bottom),16px)] pt-3 backdrop-blur-sm">
            <button
              onClick={() => stopHold()}
              className="ds-press inline-flex min-h-[72px] w-full items-center justify-center gap-2 rounded-card bg-danger-solid px-6 font-display text-title3 font-semibold text-white"
            >
              <Icon name="stop" size={18} /> Stop hold
            </button>
            <div className="mt-2 text-footnote text-ink3">or press Space</div>
          </div>
        </div>
      )
    }

    if (phase === 'reps') {
      return (
        <div className="mx-auto flex w-full max-w-lg flex-col items-center px-5 pb-10 text-center">
          <div className="mt-4 text-body font-medium text-ink2">
            {exercise.name} · Set {displaySet}/{displayTotal}
            {perSide ? ` · ${side === 'left' ? 'Left' : 'Right'}` : ''}
          </div>
          {repFilming === 'on' ? (
            <div className="mt-1 inline-flex items-center gap-1.5 text-caption font-medium text-danger-text">
              <span className="h-2 w-2 rounded-full bg-danger" aria-hidden="true" /> Filming until you log the set
            </div>
          ) : repFilming === 'lost' ? (
            <div className="mt-1 max-w-xs text-caption leading-relaxed text-ink3" role="status">
              Filming stopped, so this set has no replay to check. Log it as usual.
            </div>
          ) : null}
          <div className="mt-2 text-body text-ink2">Do your set, then log the reps.</div>
          {rung && repFilming === 'on' ? (
            <div className="mt-1 max-w-xs text-footnote leading-relaxed text-ink3">
              {rung.next
                ? `${rung.rung.standardReps} full rep${rung.rung.standardReps === 1 ? '' : 's'} in one set, checked on the replay, opens the next rung.`
                : 'Log only full reps — you check them on the replay next.'}
            </div>
          ) : null}
          <div className="mt-6 flex items-center gap-5">
            <button
              onClick={() => setPendingReps((r) => Math.max(0, r - 1))}
              aria-label="Fewer reps"
              className="grid h-14 w-14 place-items-center rounded-inner border border-line bg-surface text-ink hover:border-line-strong"
            >
              <Icon name="minus" size={20} />
            </button>
            <div className="w-32 font-display text-[80px] font-bold leading-none text-ink tnum" aria-live="polite">
              {pendingReps}
            </div>
            <button
              onClick={() => setPendingReps((r) => r + 1)}
              aria-label="More reps"
              className="grid h-14 w-14 place-items-center rounded-inner border border-line bg-surface text-ink hover:border-line-strong"
            >
              <Icon name="plus" size={20} />
            </button>
          </div>
          <div className="mt-1 text-footnote text-ink3 tnum">target {block.target.kind === 'reps' ? block.target.reps : 0}</div>
          <Button size="lg"
            onClick={() => logReps(pendingReps)}
            className="mt-8 inline-flex w-full max-w-sm items-center justify-center gap-2 "
          >
            <Icon name="check" size={18} /> Log {pendingReps} reps
          </Button>
        </div>
      )
    }

    if (phase === 'rest') {
      const nb = block ?? workout.blocks[bi]
      const nx = EXERCISE_BY_ID[nb.exerciseId]
      const advice = lastLog && (blockLogAts[bi] ?? []).includes(lastLog.at) ? adviceFor(bi, logs) : null
      const moveOnKey = `${bi}:${(blockLogAts[bi] ?? []).length}`
      const showMoveOn = Boolean(advice?.suggestMoveOn) && !keptGoing.has(moveOnKey) && si < nb.sets
      const total = restTotal || nb.restSec
      const note = lastLog ? timingNote(lastLog, state.settings.walkBackSec) : null
      return (
        <div className="relative mx-auto flex w-full max-w-lg flex-col items-center px-5 pb-10 text-center">
          <div className="mt-4 text-body font-medium uppercase tracking-wide text-ink3">
            {restRemaining <= 0 && (reviewOpen || selfCheckOpen || problemReportOpen || editingSymptom) ? 'Rest over — finish reviewing to continue' : 'Rest'}
          </div>
          <ProgressRing value={restRemaining / Math.max(1, total)} size={Math.min(210, ringSize)} stroke={10} className="mt-4">
            <div>
              <div className="font-timer text-[54px] leading-none text-ink">{fmtClock(restRemaining)}</div>
            </div>
          </ProgressRing>
          {lastLog ? (
            <div className="mt-5 flex w-full max-w-sm flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-card border border-line bg-surface p-3 pl-4 text-footnote text-ink2">
              Logged {lastLog.kind === 'hold' ? fmtHold(lastLog.value) : `${lastLog.value} reps`}
              {note ? <span className="text-caption text-ink3 tnum">{note}</span> : null}
              <span className="flex gap-1">
                <button
                  onClick={() => adjustLastLog(-1)}
                  aria-label="Decrease logged value"
                  className="grid h-10 w-10 place-items-center rounded-full border border-line bg-raised text-ink2 hover:text-ink"
                >
                  <Icon name="minus" size={13} />
                </button>
                <button
                  onClick={() => adjustLastLog(1)}
                  aria-label="Increase logged value"
                  className="grid h-10 w-10 place-items-center rounded-full border border-line bg-raised text-ink2 hover:text-ink"
                >
                  <Icon name="plus" size={13} />
                </button>
              </span>
            </div>
          ) : null}
          {/* A hold stopped at its call can log under its target when the walk
              back is quicker than the allowance. The number stays honest; the
              athlete is told what the coach takes from it. */}
          {lastLog?.kind === 'hold' && lastLog.calledAtTarget && lastLog.value < lastLog.target ? (
            <p className="mt-2 max-w-sm text-footnote leading-relaxed text-ok-text">
              You came down at the target call, so this counts as reaching your {fmtHold(lastLog.target)} target. The
              logged number is the stopwatch less the time allowed for getting back to the phone — use + if you were
              quicker.
            </p>
          ) : null}
          {/* The one question the stopwatch cannot answer for itself. Asked
              where the number it changes is already on screen, phrased as what
              the tap does, and only when the two answers actually differ. */}
          {lastLog ? stopAllowanceCorrection(lastLog) : null}
          {lastLog ? (
            <AttemptEnd
              key={`end-${lastLog.at}`}
              log={lastLog}
              askReason={lastLog.kind === 'hold' && (lastLog.section === 'main' || lastLog.section === 'strength')}
              onReason={(reason) => setEndReason(lastLog.at, reason)}
              onSymptom={(report) => recordAttemptSymptom(report, lastLog.at)}
              onEditingChange={setEditingSymptom}
            />
          ) : null}
          {lastLog?.kind === 'hold' &&
          lastLog.section === 'main' &&
          (currentStepForExercise(state, lastLog.exerciseId) !== undefined || isFilmable(lastLog.exerciseId))
            ? formRowFor(lastLog, true)
            : null}
          {lastLog?.kind === 'reps' ? repRowFor(lastLog, true) : null}
          {lastLog && (lastLog.section === 'main' || lastLog.section === 'strength') ? (
            <SetEffort
              value={lastLog.rpe}
              onChange={(rpe) =>
                setLogs((current) =>
                  current.map((log) => {
                    if (log.at !== lastLog.at) return log
                    const { rpe: _old, ...rest } = log
                    void _old
                    return rpe === undefined ? rest : { ...rest, rpe }
                  }),
                )
              }
            />
          ) : null}

          <div className="mt-5 w-full max-w-sm rounded-card border border-line bg-surface p-4 text-left text-body text-ink2">
            Next: <span className="font-medium text-ink">{nx.name}</span>
            {nx.perSide ? (
              <>
                {' '}
                · <span className="font-medium text-ink">{side} side</span>
              </>
            ) : null}{' '}
            · set {Math.floor(si / (nx.perSide ? 2 : 1)) + 1}/{Math.ceil(nb.sets / (nx.perSide ? 2 : 1))}
            {' '}
            · <span className="font-medium text-ink tnum">{nb.target.kind === 'hold' ? `${nb.target.sec}s` : `${nb.target.reps} reps`}</span>
            {advice && advice.change !== 'same' ? (
              <span
                className={`ml-1.5 rounded-full px-2 py-0.5 text-caption font-semibold tnum ${
                  advice.change === 'up' ? 'bg-ok-soft text-ok-text' : 'bg-accent-soft text-accent-text'
                }`}
              >
                {advice.change === 'up' ? 'raised' : 'eased'}
              </span>
            ) : null}
          </div>
          {advice?.reason ? (
            <p className="mx-auto mt-1.5 max-w-sm text-footnote leading-relaxed text-ink3" role="status">
              {advice.reason}
            </p>
          ) : null}
          {showMoveOn ? (
            <div className="mx-auto mt-3 w-full max-w-sm rounded-inner border border-accent/30 bg-accent-soft p-3 text-left">
              <p className="text-footnote leading-relaxed text-ink">{advice!.suggestMoveOn}</p>
              <p className="mt-1 text-caption text-ink3">A design choice borrowed from velocity-loss training — your call.</p>
              <div className="mt-2.5 flex gap-2">
                <button
                  onClick={() => skipBlock()}
                  className="min-h-11 flex-1 rounded-control bg-accent px-3 py-2 text-footnote font-semibold text-on-accent"
                >
                  Move on
                </button>
                <button
                  onClick={() => setKeptGoing((s) => new Set(s).add(moveOnKey))}
                  className="min-h-11 flex-1 rounded-control border border-line bg-surface px-3 py-2 text-footnote font-medium text-ink2 hover:text-ink"
                >
                  Keep going
                </button>
              </div>
            </div>
          ) : null}
          <div className="sticky bottom-0 z-10 mt-5 flex w-full max-w-sm gap-3 bg-bg/90 pb-[max(env(safe-area-inset-bottom),14px)] pt-3 backdrop-blur-sm">
            <button
              onClick={() => setRestEnd((e) => Math.max(e, Date.now()) + 30_000)}
              className="ds-press min-h-[52px] flex-1 rounded-control border border-line-strong bg-raised px-5 text-body font-medium text-ink"
            >
              +30s
            </button>
            <button
              onClick={() => setRestEnd(Date.now())}
              className="ds-press inline-flex min-h-[52px] flex-1 items-center justify-center gap-1.5 rounded-control bg-accent px-5 text-body font-semibold text-on-accent"
            >
              <Icon name="skip" size={15} /> Skip rest
            </button>
          </div>
        </div>
      )
    }
    return null
  }

  function summary() {
    const waiting = clipsFinalizing > 0 || busyOps.size > 0
    // The final set of a session skips the rest screen, so the stop question,
    // the end reason and the form review all need a home here.
    const finalPathHold = [...logs]
      .reverse()
      .find((log) => log.kind === 'hold' && log.raw !== undefined && isMainProgressionHold(log.exerciseId))
    const lastMain = [...logs]
      .reverse()
      .find(
        (l) =>
          l.kind === 'hold' &&
          l.section === 'main' &&
          (currentStepForExercise(state, l.exerciseId) !== undefined || isFilmable(l.exerciseId)),
      )
    const blocking = logs.filter((log) => setNeedsProgressionFormEvidence(log, state))
    // A filmed hold at the bar with no answer at all: the one thing standing between it and the unlock, said plainly
    // beside Save. The general note below once was all there was, and a 22s tuck at a 20s bar was saved unanswered.
    const unansweredAtBar = blocking.find((log) => Boolean(log.clipKey ?? log.form?.clipKey) && log.form?.confirmed !== true)
    const unreviewedFilmed = logs.filter((log) => {
      const hasClip = Boolean(log.clipKey ?? log.form?.clipKey)
      if (!hasClip || log.kind !== 'hold' || log.section !== 'main' || !isFilmable(log.exerciseId)) return false
      if (log.form?.confirmed !== true) return true
      if (isReviewOnly(log.exerciseId)) return log.form.visualReviewPassed !== true
      if (!log.form.auto) return true
      if (!athleteConfirmed(log.form, log.exerciseId)) return true
      return unseenVariantCriteria(log.exerciseId, log.form.auto).length > 0 && log.form.variantConfirmed !== true
    })
    const formLogs = lastMain
      ? [...unreviewedFilmed, ...blocking, lastMain].filter(
          (log, index, all) => all.findIndex((candidate) => candidate.at === log.at) === index,
        )
      : []
    // Filmed rep sets on a rung: the best one per movement that has not been
    // rated down. A standard is met on the best set, so that is the review
    // that matters — and it stays in place once it is given.
    const repLogs = repSetsToReview(
      logs,
      (log) =>
        Boolean(log.clipKey ?? log.form?.clipKey ?? pendingRepClips.has(log.at)) &&
        (rungInPlay(state, log.exerciseId, log) !== null || !!pullReplayFrame(log.exerciseId)),
    )
    // The last *training* set: a session ends on its cool-down, and the
    // summary once reported a stretch as "Last set" above a question about a
    // planche lean.
    const lastSet = (attemptReport && logs.find((set) => set.at === attemptReport.setAt)) || summaryLastSet(logs)
    const lastNote = lastSet ? timingNote(lastSet, state.settings.walkBackSec) : null
    const totalCaption = holdTotalCaption(logs)
    // The first time an assumed walk took off more than half a hold: say it can be measured, once.
    const walkOffer = offerWalkMeasure(logs, {
      walkBackSec: state.settings.walkBackSec,
      phoneWithinReach: state.settings.phoneWithinReach,
      seen: walkOfferSeen() && !walkOfferKept.current,
    })
    if (walkOffer && !walkOfferKept.current) {
      walkOfferKept.current = true
      markWalkOffered()
    }
    return (
      <div className="mx-auto w-full max-w-lg px-5 pb-10">
        <h1 className="mt-6 text-center font-display text-title1 font-bold text-ink">
          {attemptReport?.returnTo ? 'Training stopped' : finishedEarly ? 'Finished early' : 'Session done'}
        </h1>
        <p className="mt-1 text-center text-footnote text-ink2">{attemptReport
          ? 'Your joint report is saved. Review and save the sets you completed.'
          : reviewOlderMaximum ? 'Review the work you already did. Your next form check will use a comfortable working hold.'
          : revisingOnly ? 'Your earlier sets are saved. Review the rounds you skipped.' : logs.length ? 'Review your sets before saving.' : 'You can close this attempt without adding a session.'}</p>
        {attemptReport && attemptReport.setAt === undefined && <div className="mx-auto mt-3 max-w-sm">
          <JointReportNotice recorded={attemptReport} onUndo={undoAttemptSymptom} />
        </div>}
        {doneSets < totalSets ? (
          <p className="mx-auto mt-2 max-w-sm text-center text-footnote leading-relaxed text-ink3">
            {doneSets} of {totalSets} planned rounds done. {skippedRounds > 0 && `${skippedRounds} explicitly skipped. `}{reviewOlderMaximum ? 'The maximum-effort rounds end here.' : attemptReport
              ? 'The remaining rounds have been dropped for this session.'
              : revisingOnly ? 'Your training time stays the same.' : !logs.length ? '' : doneSets + skippedRounds < totalSets ? 'Save the sets you logged. You can return to unfinished working rounds today.' : 'Save the sets you logged.'}
          </p>
        ) : null}
        <div className="mt-4 grid grid-cols-3 gap-2.5">
          {[
            ['Training time', fmtClock(sessionElapsed)],
            ['Sets', String(doneSets)],
            ['Skill hold time', `${holdSecTotal}s`],
          ].map(([l, v]) => (
            <div key={l} className="rounded-card border border-line bg-surface p-3 text-center">
              <div className="text-caption text-ink3">{l}</div>
              <div className="font-display text-title2 font-semibold text-ink tnum">{v}</div>
            </div>
          ))}
        </div>
        {totalCaption ? <p className="mt-2 text-center text-caption text-ink3">{totalCaption}.</p> : null}
        {walkOffer ? (
          <div className="mt-3 rounded-inner border border-line bg-raised p-3 text-center">
            <p className="text-footnote leading-relaxed text-ink2">
              Most of a hold went to an assumed walk back to the phone. Measuring your own walk takes about a minute, and every main hold then
              uses it.
            </p>
            <Button
              className="mt-2"
              variant="secondary"
              onClick={() => setMeasuringWalk(true)}
            >
              Measure my walk now
            </Button>
            <p className="mt-1 text-caption text-ink3">Or later: Settings → Measure my walk.</p>
          </div>
        ) : null}
        {interruptedAt.current ? interruptedCard('summary') : null}
        {lastSet ? (
          <div className="mt-3 text-center">
            <div className="text-caption text-ink3">
              Last set: {lastSet.kind === 'hold' ? fmtHold(lastSet.value) : `${lastSet.value} reps`}{' '}
              {EXERCISE_BY_ID[lastSet.exerciseId]?.name ?? ''}
              {lastNote ? ` ${lastNote}` : ''}
            </div>
            {finalPathHold && finalPathHold.at === lastSet.at ? stopAllowanceCorrection(finalPathHold) : null}
            {(!attemptReport || attemptReport.setAt !== undefined) && <AttemptEnd
              key={`end-${lastSet.at}`}
              log={lastSet}
              askReason={lastSet.kind === 'hold' && (lastSet.section === 'main' || lastSet.section === 'strength')}
              onReason={(reason) => setEndReason(lastSet.at, reason)}
              recorded={attemptReport}
              onSymptom={(report) => recordAttemptSymptom(report, lastSet.at)}
              onUndoSymptom={undoAttemptSymptom}
            />}
          </div>
        ) : null}
        {finalPathHold && finalPathHold.at !== lastSet?.at ? (
          <div className="mt-3 text-center">
            <div className="text-caption text-ink3">
              Last {EXERCISE_BY_ID[finalPathHold.exerciseId]?.name.toLowerCase() ?? 'Path hold'}:{' '}
              {fmtHold(finalPathHold.value)} credited
            </div>
            {stopAllowanceCorrection(finalPathHold)}
          </div>
        ) : null}
        {formLogs.map((log) => formRowFor(log, false))}
        {repLogs.map((log) => repRowFor(log, false))}

        <div className="mt-5">
          <div className="mb-2 flex items-center justify-center gap-2 text-body font-medium text-ink" id="rpe-label">
            How hard was it? (RPE)
            <button
              onClick={() => setShowRpeHelp(true)}
              aria-label="What is RPE?"
              className="grid h-8 w-8 place-items-center rounded-full border border-line text-ink3 hover:text-ink"
            >
              <Icon name="info" size={12} />
            </button>
          </div>
          <div className="flex gap-2" role="group" aria-labelledby="rpe-label">
            {[6, 7, 8, 9, 10].map((n) => (
              <button
                key={n}
                onClick={() => setRpe(rpe === n ? undefined : n)}
                aria-pressed={rpe === n}
                className={`min-h-11 flex-1 rounded-control border py-2.5 font-display text-title3 font-semibold transition ${
                  rpe === n ? 'border-transparent bg-accent text-on-accent' : 'border-line bg-surface text-ink2 hover:text-ink'
                }`}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Notes — how did it feel? (optional)"
          aria-label="Session notes"
          rows={2}
          className="mt-4 w-full resize-none rounded-inner border border-line bg-surface p-4 text-body text-ink outline-none placeholder:text-ink3 focus:border-accent"
        />
        {unansweredAtBar ? (
          <p className="mt-4 rounded-control border border-accent/30 bg-accent-soft px-4 py-3 text-center text-footnote text-ink" role="status">
            Your {fmtHold(unansweredAtBar.value)} {(EXERCISE_BY_ID[unansweredAtBar.exerciseId]?.name ?? 'hold').toLowerCase()} reached
            the bar, but it has no answer yet. Answer it above: it can unlock your next step only once you do.
          </p>
        ) : blocking.length > 0 ? (
          <p className="mt-4 rounded-control border border-accent/30 bg-accent-soft px-4 py-3 text-center text-footnote text-ink">
            This unlock-level hold will still save as a PR, but mastery needs both your confirmed Clean rating and a
            passing filmed form check. True flight skills also need your no-foot-support confirmation. One isolated
            camera flag may pass; two or more flags do not.
          </p>
        ) : null}
        <div className="sticky bottom-0 z-10 mt-4 bg-bg/85 pb-[max(env(safe-area-inset-bottom),14px)] pt-3 backdrop-blur-sm">
          {waiting ? (
            <p className="mb-2 text-center text-footnote text-ink3" role="status">
              {clipsFinalizing > 0 ? 'Finishing your clip…' : 'Finishing the form check…'}
            </p>
          ) : null}
          <Button size="lg"
            onClick={!logs.length && !revisingOnly ? discard : save}
            disabled={waiting || interrupted !== null}
            className="w-full disabled:cursor-not-allowed disabled:opacity-40"
          >
            {revisingOnly ? (attemptReport ? 'Close saved workout' : 'Save skipped rounds') : !logs.length ? 'Close session' : 'Save session'}
          </Button>
          {waiting && logs.length > 0 && interrupted === null ? (
            <button
              onClick={save}
              className="mt-2 min-h-11 w-full rounded-control border border-line-strong bg-raised py-3 text-body font-medium text-ink"
            >
              Save without waiting
            </button>
          ) : null}
        </div>
        {waiting && logs.length > 0 ? (
          <p className="mt-1 text-center text-caption leading-relaxed text-ink3">
            A check or clip still finishing attaches to the saved set if the app stays open; otherwise the clip stays in
            your gallery to check later.
          </p>
        ) : null}
        {logs.length === 0 && interrupted === null ? (
          <p className="mt-2 text-center text-footnote text-ink3">Nothing was logged, so there is nothing to save.</p>
        ) : null}
        <button
          onClick={() => setConfirmExit(true)}
          className="mt-2 min-h-11 w-full rounded-control py-3 text-body font-medium text-ink3 hover:text-ink"
        >
          {logs.length ? 'Discard…' : 'Close'}
        </button>
      </div>
    )
  }

  function celebrate() {
    if (!events || !savedSession) return null
    const next = workout.request?.gymAfter
    const continueGym = next?.personal && !savedSession.remaining && !attemptReport && !isPainSafe(workout) && savedSession.sets.some((s) => s.value > 0)
    const practiced = savedSession.workoutKind !== 'micro' && savedSession.sets.filter((set) => isCameraFreePracticeSet(set, Date.now()))
      .map((set) => currentStepForExercise(state, set.exerciseId)).find((step) => step !== undefined)
    const { records, firsts } = splitRecords(events.prs)
    // Every step this session opened, on whichever road. One session can open
    // a step on two skills; the first is the hero and the rest follow it.
    const opened = (
      events.unlocks?.length
        ? events.unlocks
        : events.unlockedStep
          ? [{ stepId: events.unlockedStep, via: events.unlockedVia ?? ('bar' as const) }]
          : []
    ).filter((entry) => STEP_BY_ID[entry.stepId] !== undefined)
    const severalRoads = trackedSkills(state).length > 1
    return (
      <div className="mx-auto w-full max-w-lg px-5 pb-10 text-center">
        {opened.length ? (
          opened.map((entry, index) => {
            const unlocked = STEP_BY_ID[entry.stepId]
            return (
              <div key={entry.stepId} className={`${index ? 'mt-3' : 'mt-6'} rounded-card border border-accent/30 bg-accent-soft p-6`}>
                <div className="text-footnote font-semibold uppercase tracking-wide text-accent-text">
                  {severalRoads ? `${SKILLS[unlocked.skill].name} · step unlocked` : 'Step unlocked'}
                </div>
                <Figure
                  step={unlocked.id}
                  tone={index === 0 ? 'accent' : undefined}
                  className={`mx-auto mt-2 h-32 w-40 text-ink ${index === 0 ? 'animate-floaty' : ''}`}
                />
                <div className="font-display text-[26px] font-bold text-ink">{unlocked.name}</div>
                <p className="mt-1 text-body text-ink2">{unlocked.tagline}</p>
                <ShareProgress label="Share this" opened={{ stepId: unlocked.id, via: entry.via }} className="mt-3" />
                {entry.via === 'next-shape' ? (
                  <p className="mx-auto mt-2 max-w-sm text-footnote leading-relaxed text-ink2">
                    Opened early: you held its opening dose clean on camera while your last step was past half its bar.
                    That is the readiness the bar only predicts — keep the previous step in your sessions for a while.
                  </p>
                ) : null}
              </div>
            )
          })
        ) : (
          <h1 className="mt-8 font-display text-[26px] font-bold text-ink">
            {persist.primary === 'ok' ? 'Saved ✓' : 'Saved in the app'}
          </h1>
        )}
        {rungsOpened.map(({ skill, rung: openedRung }) => (
          <div key={openedRung.exerciseId} className="mt-3 rounded-card border border-accent/30 bg-accent-soft p-5">
            <div className="text-footnote font-semibold uppercase tracking-wide text-accent-text">
              {SKILLS[skill].ladder?.name ?? 'Push-up'} line · rung opened
            </div>
            <div className="mt-1 font-display text-[22px] font-bold text-ink">
              {EXERCISE_BY_ID[openedRung.exerciseId]?.name ?? openedRung.exerciseId}
            </div>
            <p className="mt-1 text-footnote leading-relaxed text-ink2">{openedRung.why}</p>
          </div>
        ))}
        <p className="mt-1 text-footnote text-ink3" role="status">
          {persist.primary === 'ok'
            ? 'Stored on this device.'
            : 'Not yet written to this device’s storage — use the warning at the top to export a backup now.'}
        </p>
        {insight ? (
          <div
            className={`mt-4 inline-flex items-center gap-2 rounded-full border px-4 py-2 text-footnote font-medium ${
              insight.delta >= 0 ? 'border-ok/30 bg-ok-soft text-ink' : 'border-line bg-surface text-ink2'
            }`}
          >
            <Icon name="chart" size={15} className={insight.delta >= 0 ? 'text-ok-text' : 'text-ink3'} />
            {insight.label}
          </div>
        ) : null}
        {debrief.length > 0 ? (
          <div className="mt-4 rounded-inner border border-line bg-surface p-4 text-left">
            <div className="mb-2 flex items-center gap-1.5 text-footnote font-semibold uppercase tracking-wide text-accent-text">
              <Icon name="target" size={14} /> Coach's read
            </div>
            <ul className="space-y-1.5">
              {debrief.map((d) => (
                <li key={d.text} className="flex gap-2 text-footnote leading-relaxed">
                  <span
                    className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${
                      d.kind === 'warn' ? 'bg-danger' : d.kind === 'good' ? 'bg-ok' : 'bg-ink3'
                    }`}
                  />
                  <span className="text-ink2">{d.text}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {records.length > 0 ? (
          <div className="mt-4 rounded-inner border border-line bg-surface p-4 text-left">
            <div className="mb-2 text-footnote font-semibold uppercase tracking-wide text-ink3">New records</div>
            {records.map((p) => {
              const ex = EXERCISE_BY_ID[p.exerciseId]
              return (
                <div key={`${p.exerciseId}-${p.surface ?? 'overall'}`} className="flex items-baseline justify-between py-1 text-body">
                  <span className="text-ink">
                    {ex?.name ?? p.exerciseId}
                    {p.surface ? <span className="ml-1 text-caption text-ink3">· {surfaceLabel(p.surface)}</span> : null}
                  </span>
                  <span className="font-semibold text-accent-text tnum">
                    {ex?.type === 'hold' ? fmtHold(p.value) : `${p.value} reps`}
                    {p.previous !== undefined ? (
                      <span className="ml-1.5 font-normal text-ink3">
                        was {ex?.type === 'hold' ? fmtHold(p.previous) : p.previous}
                      </span>
                    ) : null}
                  </span>
                </div>
              )
            })}
          </div>
        ) : null}
        {firsts.length > 0 ? (
          <div className="mt-4 rounded-inner border border-line bg-surface p-4 text-left">
            <div className="mb-2 text-footnote font-semibold uppercase tracking-wide text-ink3">{FIRST_HOLD_HEADING}</div>
            {firsts.map((p) => {
              const ex = EXERCISE_BY_ID[p.exerciseId]
              return (
                <div key={`${p.exerciseId}-${p.surface ?? 'overall'}`} className="flex items-baseline justify-between py-1 text-body">
                  <span className="text-ink">
                    {ex?.name ?? p.exerciseId}
                    {p.surface ? <span className="ml-1 text-caption text-ink3">· {surfaceLabel(p.surface)}</span> : null}
                  </span>
                  <span className="font-semibold text-accent-text tnum">
                    {ex?.type === 'hold' ? fmtHold(p.value) : `${p.value} reps`}
                    {p.previous !== undefined ? (
                      <span className="ml-1.5 font-normal text-ink3">
                        was {ex?.type === 'hold' ? fmtHold(p.previous) : p.previous}
                      </span>
                    ) : null}
                  </span>
                </div>
              )
            })}
            <p className="mt-1 text-caption text-ink3">{FIRST_HOLD_NOTE}</p>
          </div>
        ) : null}
        {events.achievements.length > 0 ? (
          <div className="mt-4 space-y-2">
            {events.achievements.map((id) => {
              const a = ACHIEVEMENT_BY_ID[id]
              return (
                <div key={id} className="flex items-center gap-3 rounded-inner border border-line bg-surface p-3.5 text-left">
                  <BadgeGlyph icon={a.icon} size={44} />
                  <div>
                    <div className="text-body font-semibold text-ink">{a.name}</div>
                    <div className="text-footnote text-ink2">{a.desc}</div>
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}
        {continueGym && <Button full size="lg" className="mt-6" onClick={() => onExit(savedSession.id, { ...next, openerSessionId: savedSession.id })}>
          Continue to gym <Icon name="chevronR" size={16} />
        </Button>}
        <Button size="lg" variant={continueGym ? 'secondary' : 'primary'}
          onClick={() => onExit(savedSession.id)}
          className={continueGym ? 'mt-2 w-full' : 'mt-6 w-full'}
        >
          {continueGym ? 'Finish lifts later' : 'Done'}
        </Button>
        {continueGym && <p className="mt-2 text-center text-caption text-ink2">
          Return in Train before the end of today or within {NEXT_BLOCK_HOURS} hours, whichever is later.
        </p>}
        {practiced && onViewPractice && <Button variant="secondary" full className="mt-2" onClick={() => onViewPractice(practiced.skill)}>
          View {SKILLS[practiced.skill].short} practice on Path
        </Button>}
        {onViewSession ? (
          <button
            onClick={() => onViewSession(savedSession.id)}
            className="mt-2 w-full rounded-inner border border-line bg-surface py-3 text-body font-medium text-ink2 hover:text-ink"
          >
            See it in your history
          </button>
        ) : null}
      </div>
    )
  }

  const holdRunning = phase === 'hold' && holdElapsed > 1
  const canFinishEarly = phase !== 'summary' && (logs.length > 0 || holdRunning || interrupted !== null)

  return createPortal(
    <div
      ref={sessionRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${workout.name} training session`}
      aria-hidden={layerOpen ? true : undefined}
      inert={layerOpen ? true : undefined}
      tabIndex={-1}
      className={`fixed inset-0 ${LAYER.screen} overflow-y-auto overscroll-contain bg-bg outline-none`}
    >
      <div className="app-ambient min-h-full pb-8">
        {header}
        {phase !== 'celebrate' ? progressBar : null}
        {body()}
      </div>
      <Modal open={liveReportOpen} onClose={() => setLiveReportOpen(false)} label="Report pain or discomfort">
        {liveReportOpen && <div className="p-5">
          <h2 className="mb-3 font-display text-title2 font-semibold">Report pain or discomfort</h2>
          <JointReportFields onRecord={(symptom) => recordAttemptSymptom(symptom)} onCancel={() => setLiveReportOpen(false)} />
        </div>}
      </Modal>
      <Modal open={measuringWalk} onClose={() => setMeasuringWalk(false)} label="Measure your walk back">
        {measuringWalk ? (
          <WalkBackCalibrator
            onDone={(sec) => {
              dispatch({ type: 'SET_SETTINGS', patch: { walkBackSec: sec } })
              setMeasuringWalk(false)
              pushToast(`Walk back set to ${sec.toFixed(1)}s for main Path holds. Change it any time in Settings.`, 'success')
            }}
          />
        ) : null}
      </Modal>
      <Modal open={showCheckIn} onClose={() => setShowCheckIn(false)} label="Readiness check-in">
        <CheckInForm
          context={checkInContext}
          injuryNote={state.profile.injuryNote}
          onClearInjuryNote={() => dispatch({ type: 'SET_PROFILE', patch: { injuryNote: undefined } })}
          onDone={(c) => {
            setCheckIn(c)
            setShowCheckIn(false)
            // Re-plan today's session with the answers, not just tomorrow's.
            // What changed is listed in the brief, decided by the same rails.
            onCheckInAnswered?.(c)
            pushToast('Today’s plan now reflects your answers — anything adjusted is listed below.', 'info', 4500)
          }}
          onSkip={() => setShowCheckIn(false)}
        />
      </Modal>

      <Modal
        open={showDemo}
        onClose={() => setShowDemo(false)}
        label={exercise ? `${exercise.name} exercise guide` : 'Exercise guide'}
        wide
      >
        {exercise ? <DemoHelp exercise={exercise} pinnedUrl={state.videoLinks[exercise.id]} /> : null}
      </Modal>

      <Modal open={showRpeHelp} onClose={() => setShowRpeHelp(false)} label="Rate of perceived exertion help">
        <div className="p-6">
          <h2 className="font-display text-[19px] font-semibold text-ink">What is RPE?</h2>
          <p className="mt-1.5 text-body leading-relaxed text-ink2">
            Rate of Perceived Exertion — how hard the whole session felt. Be honest: the app uses it to decide how hard
            to make your next one.
          </p>
          <div className="mt-4 space-y-1.5 text-footnote">
            {[
              ['6', 'Easy. Could have done a lot more.'],
              ['7', 'Comfortable. A few solid sets left.'],
              ['8', 'Hard but clean. The target for most days.'],
              ['9', 'Very hard. Form started to fray.'],
              ['10', 'Everything you had.'],
            ].map(([n, d]) => (
              <div key={n} className="flex gap-3 rounded-control bg-raised px-3 py-2">
                <span className="font-display font-bold text-accent-text tnum">{n}</span>
                <span className="text-ink2">{d}</span>
              </div>
            ))}
          </div>
        </div>
      </Modal>

      <Modal
        open={confirmExit}
        onClose={() => setConfirmExit(false)}
        label={phase === 'summary' ? 'Leave without saving' : 'Leave training session'}
      >
        <div className="p-6">
          {phase === 'summary' ? (
            <>
              <h2 className="pr-10 font-display text-[19px] font-semibold text-ink">
                {logs.length ? 'Leave without saving?' : 'Close this session?'}
              </h2>
              <p className="mt-1.5 text-body text-ink2">
                {logs.length
                  ? `${logs.length} logged set${logs.length === 1 ? ' is' : 's are'} not saved yet. Discarding removes ${
                      logs.length === 1 ? 'it' : 'them'
                    } for good.`
                  : 'Nothing was logged.'}
              </p>
              <div className="mt-5 flex flex-col gap-2">
                {logs.length ? (
                  <Button size="lg"
                    onClick={save}
                    className="min-h-12 "
                  >
                    Save session
                  </Button>
                ) : null}
                <button
                  onClick={() => setConfirmExit(false)}
                  className="min-h-12 rounded-control border border-line bg-surface px-4 py-3 text-body font-medium text-ink"
                >
                  Keep reviewing
                </button>
                <button
                  onClick={discard}
                  className={`min-h-12 rounded-control px-4 py-3 text-body font-semibold ${
                    logs.length ? 'bg-danger-solid text-white' : 'border border-line bg-surface text-ink2'
                  }`}
                >
                  {logs.length ? `Discard ${logs.length} set${logs.length === 1 ? '' : 's'}` : 'Close'}
                </button>
              </div>
            </>
          ) : (
            <>
              <h2 className="pr-10 font-display text-[19px] font-semibold text-ink">Leave this session?</h2>
              <p className="mt-1.5 text-body text-ink2">
                {canFinishEarly
                  ? `Finish early to review and save what you did${
                      holdRunning ? ' — the hold in progress is stopped and logged' : ''
                    }, or discard it all.`
                  : 'Nothing has been logged yet.'}
              </p>
              <div className="mt-5 flex flex-col gap-2">
                {canFinishEarly ? (
                  <Button size="lg"
                    onClick={finishEarly}
                    className="min-h-12 "
                  >
                    Finish early &amp; review
                  </Button>
                ) : null}
                <button
                  onClick={() => setConfirmExit(false)}
                  className="min-h-12 rounded-control border border-line bg-surface px-4 py-3 text-body font-medium text-ink"
                >
                  Keep training
                </button>
                <button
                  onClick={discard}
                  className={`min-h-12 rounded-control px-4 py-3 text-body font-semibold ${
                    canFinishEarly ? 'bg-danger-solid text-white' : 'border border-line bg-surface text-ink2'
                  }`}
                >
                  {canFinishEarly
                    ? `Discard${logs.length ? ` ${logs.length} set${logs.length === 1 ? '' : 's'}` : ''}`
                    : 'Leave'}
                </button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </div>,
    // Outside #root, so the app behind can be inert and hidden from assistive
    // technology while a session runs — as the gym player does.
    document.body,
  )
}

function DemoHelp({ exercise, pinnedUrl }: { exercise: Exercise; pinnedUrl?: string }) {
  const pinnedId = pinnedUrl ? youtubeId(pinnedUrl) : null
  return (
    <div className="p-6 sm:p-7">
      <div className="pr-10">
        <h2 className="font-display text-[21px] font-bold text-ink">{exercise.name}</h2>
        <p className="mt-1 text-body leading-relaxed text-ink2">{exercise.blurb}</p>
      </div>
      <MovementDemo exerciseId={exercise.id} name={exercise.name} pinnedUrl={pinnedUrl} />
      {!pinnedId && !movementVideo(exercise.id) && (
        <a
          href={demoSearchUrl(exercise)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-4 flex items-center justify-center gap-2 rounded-control border border-line bg-raised py-3 text-body font-medium text-ink transition hover:border-line-strong"
        >
          <Icon name="play" size={15} className="text-accent-text" /> Watch demos on YouTube
        </a>
      )}
      <div className="mt-4 rounded-inner border border-line bg-raised p-4">
        <div className="mb-2 text-footnote font-semibold text-ink">Step by step</div>
        <ol className="space-y-1.5 text-footnote leading-relaxed text-ink2">
          {exercise.howTo.map((s, i) => (
            <li key={s} className="flex gap-2.5">
              <span className="font-display font-semibold text-accent-text tnum">{i + 1}</span>
              {s}
            </li>
          ))}
        </ol>
      </div>
      <div className="mt-3 rounded-inner border border-line bg-raised p-4">
        <div className="mb-2 flex items-center gap-1.5 text-footnote font-semibold text-danger-text">
          <Icon name="x" size={14} /> Watch out for
        </div>
        <ul className="space-y-1.5 text-footnote leading-relaxed text-ink2">
          {exercise.mistakes.map((m) => (
            <li key={m} className="flex gap-2">
              <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-ink3" />
              {m}
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}



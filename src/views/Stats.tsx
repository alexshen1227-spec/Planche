import { Button, Card, Metric, Sheet, ToggleChip } from '../components/ds'
import { EmptyState } from '../components/ds'
import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../lib/store'
import { EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID, stepForKeyExercise, stepsOf } from '../data/progressions'
import { isQualifyingSet } from '../lib/progression'
import { ladderStatus, verifiedReps, type LadderStatus } from '../lib/repLadder'
import { SKILLS } from '../data/skills'
import { activeSkills, isSkillHold, isSurfaceAware, skillView, stepOfSkill } from '../lib/skills'
import { ACHIEVEMENTS, type AchievementProgress } from '../data/achievements'
import {
  bestSeries,
  plotsProgressionCredit,
  weeklyVolume,
  sessionDurationSec,
} from '../lib/stats'
import { coachTodayLabel } from '../lib/coachLabel'
import { skillSessionName, skillSessionPlaces } from '../lib/skillSession'
import { usePlanClock } from '../lib/plan/usePlanClock'
import { useToday } from '../lib/useToday'
import { holdTotalCaption } from '../lib/sessionSummary'
import { gymDurationSec, historyEntries, progressTotals, skillHoldSecOf, workingGymSets, workingSkillSets } from '../lib/progressTotals'
import { SessionDetail } from '../components/gym/SessionDetail'
import { GymHistory } from '../components/gym/GymHistory'
import { LiftHistory } from '../components/gym/LiftHistory'
import { WeekVolume } from '../components/plan/WeekVolume'
import {
  armStats,
  STRATEGY_BY_ID,
  formatStrategyEvidence,
  buildPlan,
  strategyStanding,
  type NoLeaderReason,
} from '../lib/coach'
import { diagnose } from '../lib/diagnose'
import { PLATEAU_LABEL } from '../lib/plateau'
import { PROGRESSION_STOP_LATENCY_SEC } from '../lib/sessionTiming'
import { BodyweightHistory } from '../components/BodyweightHistory'
import { fmtDate, fmtTime, fmtDuration, fmtHold, fmtClock } from '../lib/time'
import { HoldLineChart, VolumeBarChart, TrainingHeatmap } from '../components/charts'
import {
  describeTrend,
  filmedExercisesFor,
  formatCriterionValue,
  readFormTrends,
  type FormComparison,
} from '../lib/formTrend'
import { ClipComparison } from '../components/ClipComparison'
import { ProgressClips } from '../components/ProgressClips'
import { Icon } from '../components/Icon'
import { BadgeGlyph } from '../components/ds/BadgeGlyph'
import { Modal, SectionTitle } from '../components/ui'
import { WeeklySummary } from '../components/plan/WeeklySummary'
import { pressMilestoneProgress } from '../components/PressMilestone'
import { gymBadges } from '../lib/plan/weekly'
import { conservative } from '../lib/gym/draft'
import { pushToast } from '../lib/toast'
import type { AppState, Exercise, SkillId, TrainingSurface } from '../types'
import { surfaceLabel, TRAINING_SURFACES } from '../data/equipment'
import { ASSIST_LABEL } from '../components/SetupRow'
import { SideRecords } from '../components/SideRecords'
import { PRESS_LADDER, pressingChoiceFor, twinOf } from '../data/pressing'
import { capacityOn } from '../lib/bridge'
import { END_REASON_LABEL } from '../components/AttemptEnd'
import { programmedPress } from '../data/workouts'

/** Categories whose logs are prescribed counts, not efforts worth a record. */
const UNTRACKED_RECORD_CATEGORIES = new Set<Exercise['category']>(['general', 'wrist', 'mobility'])

/** Why no approach is marked as leading, in the athlete's words (the rule is the coach's: `strategyStanding`). */
const NO_LEADER: Record<NoLeaderReason, string> = {
  unmeasured: 'No approach has a measured result yet, so there is nothing to rank.',
  alone: 'Only one approach has a measured result so far, so there is nothing to rank it against.',
  level:
    'No approach is ahead yet: on the coach’s ranking, which pulls thinly measured results toward the average, the best of them are too close to call — so none is marked as leading.',
  split:
    'No approach is marked as leading: the one the coach ranks first does not show the biggest gain. Its ranking is more than the observed rate — clearing the bar, effort, joint reports and filmed form all count — so the two can differ.',
  flat: 'No approach is marked as leading: none has a measurable gain after it yet.',
}

/**
 * Form over weeks, per position.
 *
 * The judge already tells you whether one rep was clean. This is the question
 * it could never answer: is the lean actually getting deeper, or does it only
 * feel that way? Everything here is per exercise and excludes any set where
 * the camera said it could not see that criterion — so the coverage line
 * ("seen in 4 of 11") is part of the answer, not a footnote.
 */
/**
 * The selected skill's own rep line: its rungs in order, where the athlete is, and what a rung asks. Reps are
 * counted by the athlete and passed on the replay; the camera does not count them.
 */
function RepLadderProgress({ status, skillName }: { status: LadderStatus; skillName: string }) {
  const { ladder, rungs, index, verifiedBest, loggedBest } = status
  return (
    <section id="rep-ladder" className="scroll-mt-5">
      <SectionTitle>{ladder.name}</SectionTitle>
      <div className="rounded-card border border-line bg-surface p-4">
        <p className="mb-3 text-footnote font-medium text-ink">{pressMilestoneProgress(status)}</p>
        <ol className="space-y-2">
          {rungs.map((rung, i) => (
            <li
              key={rung.exerciseId}
              className={`flex min-h-11 items-center justify-between gap-3 rounded-control px-3 py-2 text-footnote ${
                i === index ? 'border border-accent/40 bg-accent-soft' : 'bg-raised'
              }`}
            >
              <span className="min-w-0 font-medium text-ink2">
                {EXERCISE_BY_ID[rung.exerciseId]?.name ?? rung.exerciseId}
                {i === index ? <span className="ml-2 text-caption font-bold uppercase tracking-wide text-accent-text">now</span> : null}
                {i < index ? <span className="ml-2 text-caption text-ink3">passed</span> : null}
              </span>
              <span className="shrink-0 tnum text-ink3">{i === index ? `${verifiedBest} verified · ${loggedBest} logged` : `${rung.standardReps} ${rung.standardReps === 1 ? 'rep' : 'reps'}`}</span>
            </li>
          ))}
        </ol>
        <p className="mt-2.5 text-caption leading-relaxed text-ink3">
          The {skillName.toLowerCase()} rep line moves on its own standards: a filmed set you rate Clean and pass on the replay. The camera does not count reps, so “verified” means you checked them, not that it measured them.
        </p>
      </div>
    </section>
  )
}

/**
 * The push-up versions as a ladder: where your press is now, your best reps on
 * each rung, and what opens the next one. Reps are the athlete's own logged
 * bests (any section), never a verified measure — the card says so.
 */
function PressingLadder() {
  const { state } = useStore()
  const choice = useMemo(() => pressingChoiceFor(state.stepId, capacityOn(state, state.stepId)), [state])
  // What a full day programs, after kit and any setup-answer swap.
  const current = useMemo(() => programmedPress(state), [state])
  const own = twinOf(state.stepId)
  return (
    <section id="pressing" className="scroll-mt-5">
      <SectionTitle>Pressing ladder</SectionTitle>
      <div className="rounded-card border border-line bg-surface p-4">
        <ol className="space-y-2">
          {PRESS_LADDER.map((id) => {
            const ex = EXERCISE_BY_ID[id]
            const best = state.prs[id]?.value
            const isCurrent = id === current.exerciseId
            const isOwn = id === own
            return (
              <li
                key={id}
                className={`flex min-h-11 items-center justify-between gap-3 rounded-control px-3 py-2 text-footnote ${
                  isCurrent ? 'border border-accent/40 bg-accent-soft' : 'bg-raised'
                }`}
              >
                <span className="min-w-0">
                  <span className={`font-medium ${isCurrent ? 'text-ink' : 'text-ink2'}`}>{ex.name}</span>
                  {isCurrent ? (
                    <span className="ml-2 rounded-full bg-accent px-2 py-0.5 text-caption font-bold uppercase tracking-wide text-on-accent">
                      now
                    </span>
                  ) : isOwn ? (
                    <span className="ml-2 text-caption text-ink3">your step’s version</span>
                  ) : null}
                </span>
                <span className="shrink-0 tnum text-ink3">{best ? `best ${best}` : '—'}</span>
              </li>
            )
          })}
        </ol>
        <p className="mt-2.5 text-caption leading-relaxed text-ink3">
          {current.swapped && current.note
            ? `${current.note} Reps grow by one when every set hits its target.`
            : choice.atLevel && current.exerciseId === own
              ? `You press in your step’s own shape. Reps grow by one when every set hits its target.`
              : `${choice.reason} Reps grow by one when every set hits its target.`}{' '}
          Bests are your logged reps, not camera-verified.
        </p>
      </div>
    </section>
  )
}

function FormTrendCard({ skill }: { skill: SkillId }) {
  const { state } = useStore()
  // The skill being looked at leads the list; everything else filmed follows.
  const filmed = useMemo(() => filmedExercisesFor(state, skill), [state, skill])
  const [exerciseId, setExerciseId] = useState<string | null>(null)
  const [comparing, setComparing] = useState<FormComparison | null>(null)
  const active = exerciseId && filmed.includes(exerciseId) ? exerciseId : (filmed[0] ?? null)
  const result = useMemo(() => (active ? readFormTrends(state, active) : null), [state, active])

  if (!active || !result) {
    return (
      <div id="form-trend" className="mt-6 scroll-mt-5 rounded-card border border-line bg-surface p-4">
        <h3 className="font-display text-title3 font-semibold text-ink">Form over time</h3>
        <p className="mt-1 text-footnote leading-relaxed text-ink2">
          Once you have filmed a position a few times, this compares those clips against each other — whether your
          elbows are locking out more, whether your lean is deepening, whether your hips are drifting. Turn on the
          camera check for your main sets and it fills in on its own.
        </p>
      </div>
    )
  }

  const DIRECTION_STYLE: Record<'improving' | 'declining' | 'steady', string> = {
    improving: 'border-ok/30 bg-ok-soft text-ok-text',
    declining: 'border-danger/30 bg-danger-soft text-danger-text',
    steady: 'border-line bg-raised text-ink2',
  }

  return (
    <div id="form-trend" className="mt-6 scroll-mt-5 rounded-card border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-display text-title3 font-semibold text-ink">Form over time</h3>
          <div className="text-footnote text-ink2">
            What the camera measured across your filmed {EXERCISE_BY_ID[active]?.name.toLowerCase() ?? 'sets'} sets
          </div>
        </div>
        {filmed.length > 1 ? (
          <label className="w-full text-footnote text-ink2 sm:w-auto">
            <span className="sr-only">Exercise to show form trends for</span>
            <select
              value={active}
              onChange={(e) => setExerciseId(e.target.value)}
              className="min-h-11 w-full rounded-control border border-line bg-raised px-3 text-footnote font-medium text-ink outline-none focus:border-accent"
            >
              {filmed.map((id) => (
                <option key={id} value={id}>
                  {EXERCISE_BY_ID[id]?.name ?? id}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {result.kind === 'insufficient' ? (
        <div className="mt-3 rounded-inner border border-dashed border-line-strong p-4 text-footnote leading-relaxed text-ink2">
          <span className="font-medium text-ink">Not enough yet.</span> {result.need}
        </div>
      ) : (
        <>
          <ul className="mt-3 divide-y divide-line border-t border-line">
            {result.trends.map((t) => (
              <li key={t.criterion} className="py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 text-body font-semibold text-ink">{t.label}</span>
                  <span
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 text-caption font-semibold uppercase tracking-wide ${
                      DIRECTION_STYLE[t.direction]
                    }`}
                  >
                    {t.direction}
                  </span>
                </div>
                <div className="mt-0.5 text-caption text-ink3">
                  seen in {t.seen} of {t.seen + t.unseen} filmed sets
                  {t.confidence === 'low' ? ' · low confidence' : ''}
                </div>
                <p className="mt-1 text-footnote leading-relaxed text-ink2">{describeTrend(t)}</p>
              </li>
            ))}
          </ul>
          {/* One comparison for the card, not one per row: it is the same two
              clips whichever criterion you came in for, and four buttons
              saying the same thing is how a useful screen becomes a busy one. */}
          {result.comparison ? (
            <button
              onClick={() => setComparing(result.comparison)}
              className="mt-3 flex min-h-11 w-full flex-wrap items-center justify-center gap-x-2 rounded-control border border-line-strong bg-raised px-4 py-2 text-footnote font-medium text-ink"
            >
              <Icon name="monitor" size={15} /> Watch then and now
              <span className="text-ink3">
                · {fmtDate(result.comparison.from.at)} vs {fmtDate(result.comparison.to.at)}
              </span>
            </button>
          ) : null}

          {/* Recordings are pruned, so the comparison window silently shrinks
              to the retention period unless a clip is pinned. Said once, here,
              at the moment it is relevant — not as a standing banner. */}
          {result.comparison === null ? (
            <p className="mt-3 text-footnote leading-relaxed text-ink3">
              A camera trend needs two comparable readings at least three days apart. You can compare saved footage in Skill clips over time.
            </p>
          ) : null}

          {result.skipped.length > 0 ? (
            <p className="mt-3 text-footnote leading-relaxed text-ink3">
              Not trended:{' '}
              {result.skipped.map((s, i) => (
                <span key={s.label}>
                  {i > 0 ? '; ' : ''}
                  <span className="font-medium text-ink2">{s.label}</span> — {s.reason}
                </span>
              ))}
              .
              {result.skipped.some((s) => s.cause === 'framing')
                ? ' For anything out of shot, framing is the usual cause; the live guide on the ready screen catches it before you start.'
                : ''}
            </p>
          ) : null}
          <p className="mt-3 text-footnote leading-relaxed text-ink3">
            Sets where the camera could not see a criterion are left out rather than averaged in, and a change smaller
            than the camera's own measurement error is reported as steady rather than as progress.
          </p>
        </>
      )}

      <Modal open={comparing !== null} onClose={() => setComparing(null)} label="Then and now form comparison" wide>
        {comparing ? <ThenAndNow comparison={comparing} exerciseId={active} /> : null}
      </Modal>
    </div>
  )
}

/**
 * The same position, months apart, playing side by side.
 *
 * A trend can tell you the body line drifted from 0.18 to 0.40. It cannot show
 * you what 0.40 looks like, and that is the thing you actually have to change.
 * Clips are kept for a limited time, so either of these can have been pruned —
 * the player reports its own availability and this says so plainly rather than
 * showing a dead frame.
 */
function ThenAndNow({ comparison, exerciseId }: { comparison: FormComparison; exerciseId: string }) {
  const { state } = useStore()
  const filmed = useMemo(() => new Map(state.sessions.flatMap((session) => session.sets.map((set) =>
    [set.clipKey ?? set.form?.clipKey, set] as const))), [state.sessions])
  const days = Math.max(1, Math.round((comparison.to.at - comparison.from.at) / 86_400_000))

  return (
    <div className="p-4">
      <div className="pr-10">
        <h2 className="font-display text-title2 font-bold text-ink">Then and now</h2>
        <p className="mt-1 text-footnote leading-relaxed text-ink2">
          These readings of the {EXERCISE_BY_ID[exerciseId]?.name.toLowerCase() ?? 'exercise'} were recorded {days} day{days === 1 ? '' : 's'} apart.
        </p>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:gap-3">
        {(['from', 'to'] as const).map((side) => (
          <div key={side}>
            <div className="mb-1.5 flex items-baseline justify-between gap-2">
              <span className="text-footnote font-semibold text-ink">{side === 'from' ? 'Then' : 'Now'}</span>
              <span className="text-footnote text-ink3">{fmtDate(comparison[side].at)}</span>
            </div>
          </div>
        ))}
      </div>
      <ClipComparison clips={[
        { key: comparison.from.clipKey, set: filmed.get(comparison.from.clipKey) },
        { key: comparison.to.clipKey, set: filmed.get(comparison.to.clipKey) },
      ]} labels={['Earlier form clip', 'Latest form clip']} />

      <p className="sr-only">What the camera measured in each clip</p>
      <ul className="mt-4 divide-y divide-line border-t border-line">
        {comparison.criteria.map((c) => (
          <li key={c.label} className="py-3">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 text-body text-ink">{c.label}</span>
              <span
                className={`shrink-0 text-footnote font-medium ${
                  c.direction === 'improving'
                    ? 'text-ok-text'
                    : c.direction === 'declining'
                      ? 'text-danger-text'
                      : 'text-ink3'
                }`}
              >
                {c.direction === 'steady' ? 'no real change' : c.direction}
              </span>
            </div>
            <div className="mt-0.5 text-footnote text-ink2 tnum">
              Then {formatCriterionValue(c.from, c.unit)} · Now{' '}
              <span className="font-medium text-ink">{formatCriterionValue(c.to, c.unit)}</span>
            </div>
          </li>
        ))}
      </ul>

      <p className="mt-3 text-footnote leading-relaxed text-ink3">
        Only criteria the camera measured in <em>both</em> clips are listed — comparing a reading against a blank would
        make framing look like progress.
      </p>
    </div>
  )
}

function achievementProgressText(progress: AchievementProgress): string {
  if (progress.unit === 'duration') return `${fmtDuration(progress.current)} / ${fmtDuration(progress.target)}`
  if (progress.unit === 'seconds') return `${fmtHold(progress.current)} / ${fmtHold(progress.target)}`
  if (progress.unit === 'score') return `${progress.current} / ${progress.target} score`
  return `${progress.current} / ${progress.target}`
}

interface StatsProps {
  /** Open this session's history entry and bring it into view. */
  focusSessionId?: string | null
  onFocused?: () => void
}

function ProgressNavigation({ sections }: { sections: [string, string][] }) {
  return (
    <nav aria-label="Progress sections" className="mt-4 flex flex-wrap gap-1 rounded-card border border-line bg-surface p-1">
      {sections.map(([id, label]) => (
        <a key={id} href={`#${id}`} className="inline-flex min-h-11 items-center rounded-control px-3 text-footnote font-medium text-ink2 transition hover:bg-raised hover:text-ink">
          {label}
        </a>
      ))}
    </nav>
  )
}

function Consistency({ state }: { state: AppState }) {
  return <section className="rounded-card border border-line bg-surface p-4">
    <h2 className="font-display text-title3 font-semibold text-ink">Consistency</h2>
    <p className="mb-4 text-footnote text-ink2">Skill and gym training over the last 16 weeks. Darker squares show days with more working sets.</p>
    <TrainingHeatmap sessions={state.sessions} gymSessions={state.gym?.sessions} />
  </section>
}

export function Stats(props: StatsProps = {}) {
  const { state } = useStore()
  if (state.gym?.prefs?.goals.skills === 0 && !state.sessions.length) {
    return (
      <div className="animate-rise space-y-6">
        <h1 className="font-display text-title1 font-bold text-ink">Progress</h1>
        <ProgressNavigation sections={[[ 'history', 'History' ], [ 'lift-history', 'Lift history' ], [ 'this-week', 'This week' ], [ 'volume', 'Muscles' ]]} />
        <div id="this-week" className="scroll-mt-5"><WeeklySummary /></div>
        <Consistency state={state} />
        <div id="history" className="scroll-mt-5"><GymHistory /></div>
        <LiftHistory />
        <BodyweightHistory />
        <ProgressClips hideWhenEmpty />
        <div id="volume" className="scroll-mt-5"><WeekVolume /></div>
      </div>
    )
  }
  return <SkillStats {...props} />
}

function SkillStats({ focusSessionId = null, onFocused }: StatsProps) {
  const { state: whole, dispatch } = useStore()
  // What the coach has learned, the forecast and the plateau read are all per
  // skill; history, records and achievements are the whole athlete's.
  const skills = activeSkills(whole)
  const [pickedSkill, setPickedSkill] = useState<SkillId | null>(null)
  const viewSkill: SkillId = pickedSkill && skills.includes(pickedSkill) ? pickedSkill : skills[0]
  const state = useMemo(() => skillView(whole, viewSkill), [whole, viewSkill])
  // The selected skill's own rep line (the handstand push-up, the 90° push-up), or nothing: the planche has the pressing ladder.
  const repLadder = useMemo(() => (viewSkill === 'planche' ? null : ladderStatus(whole, viewSkill)), [whole, viewSkill])
  const [chartEx, setChartEx] = useState(() => STEP_BY_ID[state.stepId].keyExerciseId)
  // Changing skill moves the chart to that skill's key hold.
  useEffect(() => {
    setChartEx(STEP_BY_ID[stepOfSkill(whole, viewSkill)].keyExerciseId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewSkill])
  const [chartSurface, setChartSurface] = useState<TrainingSurface | 'all'>('all')
  const [holdMeasure, setHoldMeasure] = useState<'practice' | 'verified' | null>(null)
  const [expanded, setExpanded] = useState<string | null>(focusSessionId)
  useEffect(() => {
    if (!focusSessionId) return
    setExpanded(focusSessionId)
    // After layout, so the entry exists to scroll to.
    const timer = window.setTimeout(() => {
      const card = [...document.querySelectorAll<HTMLElement>('[data-session]')].find(
        (el) => el.dataset.session === focusSessionId,
      )
      card?.scrollIntoView({ block: 'center' })
      card?.querySelector<HTMLElement>('button[aria-expanded]')?.focus({ preventScroll: true })
      onFocused?.()
    }, 50)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSessionId])
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [achievementFilter, setAchievementFilter] = useState<'all' | 'earned' | 'next' | 'locked'>('next')

  const chartIsPlanche = isSurfaceAware(EXERCISE_BY_ID[chartEx])
  const gradedHold = plotsProgressionCredit(chartEx)
  const surface = chartIsPlanche && chartSurface !== 'all' ? chartSurface : undefined
  const verifiedSeries = useMemo(() => bestSeries(state, chartEx, surface), [state, chartEx, surface])
  const practiceSeries = useMemo(() => gradedHold ? bestSeries(state, chartEx, surface, 'practice') : [],
    [state, chartEx, surface, gradedHold])
  const chartIsPractice = gradedHold && (holdMeasure === 'practice' || (holdMeasure === null && !verifiedSeries.length && practiceSeries.length > 0))
  const chartIsCredit = gradedHold && !chartIsPractice
  const series = chartIsPractice ? practiceSeries : verifiedSeries
  const chartLabel = chartIsPractice ? 'Best clean-rated hold per session' : chartIsCredit ? 'Form-qualified credit per session' : 'Best hold per session'
  /**
   * Why the trend is empty, when it is not simply "you have not trained it".
   *
   * A planche series only plots form-qualified sets, so an athlete who logs
   * this hold every week but does not film it sees nothing — and the default
   * prompt tells them to log sessions they have already logged, which reads
   * as a broken app rather than a missing camera check.
   */
  const chartEmptyHint = useMemo(() => {
    if (series.length >= 2) return undefined
    // One qualified session is evidence that exists — it just is not a trend
    // yet. Saying "none is form-qualified" beside it denied the athlete's
    // own verified hold.
    if (series.length === 1) {
      const only = series[0]
      return `One ${chartIsPractice ? 'clean-rated practice ' : chartIsCredit ? 'form-qualified ' : ''}session so far: ${fmtHold(only.value)} on ${fmtDate(
        only.at,
      )}. A trend needs a second one.`
    }
    const logged = state.sessions.reduce(
      (n, session) => n + session.sets.filter((set) => set.exerciseId === chartEx && set.value > 0).length,
      0,
    )
    if (chartIsPractice) return 'Rate a working hold Clean after training to start the practice trend. Each point shows your best unassisted hold that session.'
    if (logged === 0) return undefined
    if (!chartIsCredit) return undefined
    if (chartIsPlanche && chartSurface !== 'all') {
      return `No form-qualified ${surfaceLabel(chartSurface).toLowerCase()} sets yet. Try “All surfaces”, or film a set on this surface.`
    }
    return `${logged} set${logged === 1 ? '' : 's'} of this hold logged, but none is form-qualified yet. This chart plots the credit that counts toward unlocking — sets you rated Clean that also passed a filmed check, up to the camera's clean window${
      EXERCISE_BY_ID[chartEx]?.perSide ? ', and the weaker side when both were trained' : ''
    }. You can see every logged set in History.`
  }, [series, state.sessions, chartEx, chartIsPlanche, chartIsCredit, chartIsPractice, chartSurface])

  const arms = useMemo(() => armStats(state), [state])
  const triedArms = useMemo(() => arms.filter((arm) => arm.attempts > 0).length, [arms])
  const measuredArms = useMemo(() => arms.filter((arm) => arm.n > 0).length, [arms])
  // Re-planned on the same clock as Home's coach card, so the two cannot describe different moments.
  const todayKey = useToday()
  const clock = usePlanClock()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const coachPick = useMemo(() => buildPlan(state), [state, todayKey, clock])
  const standing = useMemo(
    () => strategyStanding(arms, STEP_BY_ID[state.stepId]?.unlockSec ?? 20),
    [arms, state.stepId],
  )
  const maxArmRate = useMemo(() => Math.max(0.001, ...arms.map((a) => Math.abs(a.secPerWeek ?? 0))), [arms])
  const diag = useMemo(() => diagnose(state, Date.now(), coachPick.plateau), [state, coachPick])
  const volume = useMemo(() => weeklyVolume(state, 12), [state])
  const sessions = useMemo(() => [...state.sessions].sort((a, b) => b.startedAt - a.startedAt), [state.sessions])
  // Skill and gym sessions together, so the list holds what "Sessions" counts.
  const history = useMemo(() => historyEntries(sessions, whole.gym?.sessions ?? []), [sessions, whole.gym?.sessions])
  const totals = useMemo(() => progressTotals(whole), [whole])
  const holdCaption = useMemo(() => holdTotalCaption(whole.sessions.flatMap((x) => x.sets)), [whole.sessions])
  const [openGymId, setOpenGymId] = useState<string | null>(null)
  const openGym = whole.gym?.sessions.find((session) => session.id === openGymId)

  // The selector leads with the viewed skill's own road, then any other hold
  // that has actually been logged. Every hold in the catalogue used to be
  // listed — some fifty entries, stretches included, for a chart most of them
  // could never fill.
  const roadHolds = useMemo(
    () =>
      stepsOf(viewSkill)
        .map((step) => EXERCISE_BY_ID[step.keyExerciseId])
        .filter((exercise, index, all) => exercise !== undefined && all.indexOf(exercise) === index),
    [viewSkill],
  )
  const otherHolds = useMemo(() => {
    const onRoad = new Set(roadHolds.map((exercise) => exercise.id))
    const logged = new Set(
      whole.sessions.flatMap((session) =>
        session.sets
          // Training holds only: a cool-down stretch is logged at its prescribed
          // time every session and has no trend worth a chart.
          .filter((set) => set.kind === 'hold' && set.value > 0 && set.section !== 'warmup' && set.section !== 'cooldown')
          .map((set) => set.exerciseId),
      ),
    )
    return EXERCISES.filter(
      (e) =>
        e.type === 'hold' && !onRoad.has(e.id) && (logged.has(e.id) || e.id === chartEx),
    )
  }, [roadHolds, whole.sessions, chartEx])
  const chartStep = stepForKeyExercise(chartEx)
  // Training movements only. Warm-up drills, wrist prep and stretches are
  // logged at their prescribed counts, so the board filled with "records" of
  // ten arm circles and a thirty-second stretch. The planche line leads.
  const trackedPrs = useMemo(
    () =>
      Object.entries(state.prs)
        .map(([id, pr]) => ({ ex: EXERCISE_BY_ID[id], pr }))
        .filter((x) => x.ex && !UNTRACKED_RECORD_CATEGORIES.has(x.ex.category))
        .sort(
          (a, b) =>
            Number(isSkillHold(b.ex)) - Number(isSkillHold(a.ex)) || b.pr.at - a.pr.at,
        ),
    [state.prs],
  )

  // A skill's badges are listed for an athlete who trains it or has earned
  // one — not thirty locked badges for roads nobody is on.
  const listedAchievements = useMemo(
    () =>
      ACHIEVEMENTS.filter(
        (achievement) => whole.achievements[achievement.id] ||
          ((!achievement.skill || skills.includes(achievement.skill)) && (achievement.id !== 'tester' || !conservative(whole.profile))),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [skills.join(','), whole.achievements, whole.profile.birthYear, todayKey],
  )
  // The gym's badges sit in the same cabinet: "First lift" once unlocked
  // while the count beside it still read 0 of 41.
  const achievementCards = useMemo(
    (): { achievement: Pick<(typeof ACHIEVEMENTS)[number], 'id' | 'name' | 'desc' | 'icon'>; order: number; at?: number; progress: AchievementProgress | null; ratio: number }[] => [
      ...listedAchievements.map((achievement, order) => {
        const at = state.achievements[achievement.id]
        const progress = !at && achievement.progress ? achievement.progress(state) : null
        return {
          achievement,
          order,
          at,
          progress,
          ratio: progress ? Math.min(1, progress.current / Math.max(1, progress.target)) : 0,
        }
      }),
      ...gymBadges(whole).map((b, i) => ({
        achievement: { id: b.id, name: b.name, desc: b.desc, icon: b.icon },
        order: listedAchievements.length + i,
        ...(b.at !== undefined ? { at: b.at } : {}),
        progress: null,
        ratio: 0,
      })),
    ],
    [state, whole, listedAchievements],
  )
  const unlockedCount = achievementCards.filter((card) => card.at).length
  const lockedCount = achievementCards.length - unlockedCount
  const nextAchievementCards = useMemo(
    () =>
      achievementCards
        .filter((card) => !card.at && card.progress)
        .sort((a, b) => b.ratio - a.ratio || a.order - b.order),
    [achievementCards],
  )
  const visibleAchievementCards = useMemo(() => {
    if (achievementFilter === 'earned') {
      return achievementCards.filter((card) => card.at).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    }
    if (achievementFilter === 'next') return nextAchievementCards.slice(0, 8)
    if (achievementFilter === 'locked') {
      return achievementCards
        .filter((card) => !card.at)
        .sort((a, b) => b.ratio - a.ratio || a.order - b.order)
    }
    return [...achievementCards].sort((a, b) => {
      if (Boolean(a.at) !== Boolean(b.at)) return a.at ? -1 : 1
      if (a.at && b.at) return b.at - a.at
      return b.ratio - a.ratio || a.order - b.order
    })
  }, [achievementCards, achievementFilter, nextAchievementCards])

  return (
    <div className="animate-rise">
      <h1 className="font-display text-title1 font-bold text-ink">Progress</h1>
      <ProgressNavigation sections={[
        ['records', 'Records'], ['history', 'History'], ['trends', 'Trends'],
        ...(whole.gym?.sessions.length ? [['lift-history', 'Lift history'] as [string, string]] : []),
        ['skill-clips', 'Skill clips'], ['form-trend', 'Form over time'], ['insights', 'Coach insights'], ['achievements', 'Achievements'],
      ]} />
      <h2 className="sr-only">This week</h2>
      <div className="mt-6">
        <WeeklySummary />
      </div>
      {Boolean(whole.gym?.prefs?.musclesPriority.length) && <div className="mt-6"><WeekVolume /></div>}
      {skills.length > 1 ? (
        <div className="mt-6">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Skill shown">
            {skills.map((skill) => (
              <ToggleChip key={skill} active={skill === viewSkill} onClick={() => setPickedSkill(skill)}>
                {SKILLS[skill].name}
              </ToggleChip>
            ))}
          </div>
          <p className="mt-2 text-caption text-ink3">Trends and the coach's findings are per skill; history and records are all of you.</p>
        </div>
      ) : null}

      <Card className="mt-6">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Metric
            label="Sessions"
            value={totals.sessions}
            sub={totals.mixedSessions
              ? `${totals.mixedSessions} mixed · ${totals.skillSessions - totals.mixedSessions} skill · ${totals.gymSessions - totals.mixedSessions} gym`
              : `${totals.skillSessions} skill · ${totals.gymSessions} gym`}
          />
          <Metric label="Working sets" value={totals.sets} sub={`${totals.skillSets} skill · ${totals.gymSets} gym`} />
          <Metric label="Skill hold time" value={fmtDuration(totals.skillHoldSec)} sub="All time" />
          <Metric
            label="Achievements"
            value={
              <>
                {unlockedCount}
                <span className="text-body text-ink3">/{achievementCards.length}</span>
              </>
            }
          />
        </div>
        <p className="mt-4 text-footnote leading-relaxed text-ink3">
          Working sets leave out warm-ups and cool-down stretches. Skill hold time adds up your key holds and strength
          holds, as “This week” does — so a week holding all your training shows the same seconds in both, and in
          History.
          {holdCaption ? ` Across everything: ${holdCaption}.` : ''}
        </p>
      </Card>

      {/* Hold trend */}
      <SectionTitle>Trends</SectionTitle>
      <div id="trends" className="mt-6 scroll-mt-5 rounded-card border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-title3 font-semibold text-ink">
              {chartLabel}
            </h3>
            <div className="text-footnote text-ink2">
              {EXERCISE_BY_ID[chartEx]?.name}
              {chartIsPlanche && chartSurface !== 'all' ? ` · ${surfaceLabel(chartSurface)}` : ''}
            </div>
          </div>
          <select
            value={chartEx}
            onChange={(e) => setChartEx(e.target.value)}
            aria-label="Exercise shown in hold trend"
            className="min-h-11 rounded-control border border-line bg-raised px-3 py-2 text-footnote text-ink outline-none focus:border-accent"
          >
            <optgroup label={`${SKILLS[viewSkill].name} road`}>
              {roadHolds.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </optgroup>
            {otherHolds.length ? (
              <optgroup label="Other holds you have logged">
                {otherHolds.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </div>
        {chartIsPlanche ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            <button
              onClick={() => setChartSurface('all')}
              aria-pressed={chartSurface === 'all'}
              className={`min-h-11 rounded-full border px-3 text-caption font-medium ${
                chartSurface === 'all' ? 'border-transparent bg-accent text-on-accent' : 'border-line text-ink2'
              }`}
            >
              All surfaces
            </button>
            {TRAINING_SURFACES.map((item) => (
              <button
                key={item.id}
                onClick={() => setChartSurface(item.id)}
                disabled={item.id === 'parallettes' && !state.profile.equipment.includes('parallettes')}
                aria-pressed={chartSurface === item.id}
                className={`min-h-11 rounded-full border px-3 text-caption font-medium disabled:opacity-35 ${
                  chartSurface === item.id
                    ? 'border-transparent bg-accent text-on-accent'
                    : 'border-line text-ink2'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
        {gradedHold && (practiceSeries.length > 0 || holdMeasure !== null) ? (
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Hold measurement">
            {(['practice', 'verified'] as const).map((measure) => {
              const selected = measure === 'practice' ? chartIsPractice : chartIsCredit
              return <button type="button" key={measure} aria-pressed={selected}
                onClick={() => setHoldMeasure(measure)}
                className={`min-h-11 rounded-full border px-3 text-footnote font-medium ${selected ? 'border-transparent bg-accent text-on-accent' : 'border-line text-ink2'}`}>
                {measure === 'practice' ? 'Clean-rated practice' : 'Filmed verification'}
              </button>
            })}
          </div>
        ) : null}
        <div className="mt-3">
          <HoldLineChart
            points={series}
            goal={chartStep?.unlockSec}
            emptyHint={chartEmptyHint}
            label={chartLabel}
          />
        </div>
      </div>

      {/* What the camera has measured about one position over weeks */}
      <ProgressClips />
      <FormTrendCard key={viewSkill} skill={viewSkill} />

      {/* Weekly volume */}
      <div id="insights" className="mt-6 scroll-mt-5 rounded-card border border-line bg-surface p-4">
        <h3 className="font-display text-title3 font-semibold text-ink">Weekly hold volume</h3>
        <div className="text-footnote text-ink2">Seconds accumulated in holds, last 12 weeks</div>
        <div className="mt-3">
          <VolumeBarChart weeks={volume} />
        </div>
      </div>

      {/* Where the key hold stands — the coach's own plateau verdict, so this
          screen and Home can never disagree about whether you are stuck. */}
      <div className="mt-6 rounded-card border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-title3 font-semibold text-ink">Why am I stuck?</h3>
          <span
            className={`rounded-full px-3 py-1 text-footnote font-semibold ${
              diag.status === 'progressing'
                ? 'bg-ok-soft text-ok-text'
                : diag.status === 'stalled' || diag.status === 'regressing'
                  ? 'bg-danger-soft text-danger-text'
                  : 'bg-line text-ink2'
            }`}
          >
            {diag.status === 'progressing'
              ? 'Progressing'
              : diag.status === 'stalled'
                ? `Flat ~${diag.plateau?.weeksFlat ?? 0} week${diag.plateau?.weeksFlat === 1 ? '' : 's'}`
                : diag.status === 'regressing'
                  ? 'Going backwards'
                  : diag.status === 'noisy'
                    ? 'Too noisy to call'
                    : 'Too early to call'}
          </span>
        </div>
        <p className="mt-1 max-w-2xl text-footnote leading-relaxed text-ink2">{diag.summary}</p>
        {diag.plateau ? (
          <div className="mt-3 rounded-inner border border-line bg-raised p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-body font-semibold text-ink">{PLATEAU_LABEL[diag.plateau.cause]}</span>
              <span className="text-footnote text-ink3">
                {diag.plateau.confidence === 'good'
                  ? 'confident read'
                  : diag.plateau.confidence === 'moderate'
                    ? 'likely cause'
                    : 'best guess'}
              </span>
            </div>
            <p className="mt-1 text-footnote leading-relaxed text-ink2">{diag.plateau.evidence}</p>
            <p className="mt-1 text-footnote leading-relaxed text-ink">
              {coachPick.loadPermission === 'none'
                ? 'Worth fixing, but not today — what you reported in your check-in comes first.'
                : diag.plateau.intervention}
            </p>
          </div>
        ) : null}
        {diag.causes.length > 0 ? (
          <div className="mt-3 space-y-2">
            {diag.causes.map((c) => (
              <div key={c.id} className="rounded-inner border border-line bg-raised p-3.5">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      c.severity === 'high' ? 'bg-danger' : c.severity === 'medium' ? 'bg-accent' : 'bg-ink3'
                    }`}
                  />
                  <span className="text-body font-semibold text-ink">{c.title}</span>
                </div>
                <p className="mt-1 text-footnote leading-relaxed text-ink2">{c.detail}</p>
                <p className="mt-1 text-footnote leading-relaxed text-ink">
                  <span className="font-medium text-accent-text">Do this:</span> {c.fix}
                </p>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <BodyweightHistory />

      {/* What the coach learned */}
      <div className="mt-6 rounded-card border border-line bg-surface p-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h3 className="font-display text-title3 font-semibold text-ink">
              What your coach has learned{skills.length > 1 ? ` · ${SKILLS[viewSkill].name}` : ''}
            </h3>
            <div className="max-w-xl text-footnote leading-relaxed text-ink2">
              It tries different ways of shaping your main sets, then looks at how your key hold moved in the sessions
              after each. The approach with the best measured results gets used most, and untested ones get their turn —
              these are observations from your log, not proof of what caused a gain.
            </div>
          </div>
          <span className="rounded-full bg-accent-soft px-3 py-1 text-footnote font-semibold text-accent-text">
            {coachTodayLabel(STRATEGY_BY_ID[coachPick.strategy].name, skills.length > 1 ? SKILLS[viewSkill].name : null)}
          </span>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-caption font-medium text-ink2">
          <span className="rounded-full border border-line bg-raised px-2.5 py-1 tnum">{triedArms}/5 tried</span>
          <span className="rounded-full border border-line bg-raised px-2.5 py-1 tnum">{measuredArms}/5 measured</span>
          {arms.some((arm) => arm.attempts > arm.n) ? (
            <span className="text-ink3">A try becomes measurable after a later key-hold session.</span>
          ) : null}
        </div>
        {/* A ranking with no leader says so, and why — it is not left to the
            absence of a badge. */}
        {standing.leader === null ? (
          <p className="mt-2 text-footnote leading-relaxed text-ink2" role="status">
            {NO_LEADER[standing.why]}
          </p>
        ) : null}

        <div className="mt-4 space-y-2.5">
          {arms.map((a) => {
            const def = STRATEGY_BY_ID[a.id]
            const isLeading = standing.leader === a.id
            return (
              <div key={a.id} className="rounded-inner border border-line bg-raised p-3.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-body font-semibold text-ink">{def.name}</span>
                    {isLeading ? (
                      // "Leading", not "fastest": ranked first by the coach,
                      // clear of the next, with the biggest observed gain — and
                      // still an observation, not a cause.
                      <span
                        className="rounded-full bg-ok-soft px-2 py-0.5 text-caption font-bold uppercase tracking-wide text-ok-text"
                        title="Ranked first by the coach, clear of the next, with the biggest observed gain so far — not proof it causes faster gains"
                      >
                        leading
                      </span>
                    ) : null}
                    {a.id === coachPick.strategy ? (
                      <span className="rounded-full bg-accent-soft px-2 py-0.5 text-caption font-bold uppercase tracking-wide text-accent-text">
                        today
                      </span>
                    ) : null}
                  </div>
                  <span className="text-footnote font-medium text-ink2 tnum">
                    {formatStrategyEvidence(a)}
                  </span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
                  <div
                    className={`h-full rounded-full ${
                      (a.secPerWeek ?? 0) < 0 ? 'bg-danger/60' : isLeading ? 'bg-ok' : 'bg-accent/60'
                    }`}
                    style={{
                      width: `${
                        a.n === 0 || a.secPerWeek === null ? 0 : Math.max(3, (Math.abs(a.secPerWeek) / maxArmRate) * 100)
                      }%`,
                    }}
                  />
                </div>
                <div className="mt-1.5 text-footnote leading-relaxed text-ink3">{def.blurb}</div>
              </div>
            )
          })}
        </div>
        <div className="mt-3 space-y-1 text-footnote leading-relaxed text-ink3">
          <p>
            Rates come from your current step's key hold and are worked out again from your history, so deleting a
            session updates them too.
          </p>
          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 font-medium text-ink2">
              How the numbers are kept honest
              <Icon name="chevronD" size={14} className="transition-transform group-open:rotate-180" />
            </summary>
          <p>
            One good or bad day does not move things: a strategy needs real evidence before it counts as your best,
            targets follow your typical hold rather than your single best, and a session far from your usual (more than
            about 22% off your own trend) pauses changes instead of driving them.
            {' '}
            {state.settings.phoneWithinReach
              ? `Timed holds have your ${state.settings.stopLatencySec.toFixed(1)}s calibrated stop delay taken off`
              : `Main Path holds — all but the ones held within reach of the phone, such as a lean — have ${Math.max(state.settings.walkBackSec ?? PROGRESSION_STOP_LATENCY_SEC, state.settings.stopLatencySec).toFixed(
                  1,
                )}s taken off for getting back to the phone, and other timed holds your ${state.settings.stopLatencySec.toFixed(
                  1,
                )}s calibrated delay`}
            {' '}— each set can be corrected on the rest screen, and a hold timed from its video has nothing taken off.
          </p>
          </details>
        </div>
      </div>

      {/* Consistency heatmap */}
      <Consistency state={whole} />

      {/* The pressing ladder: the push-up versions as a road of their own */}
      {viewSkill === 'planche' ? <PressingLadder /> : null}
      {repLadder ? <RepLadderProgress status={repLadder} skillName={SKILLS[viewSkill].name} /> : null}

      {/* PR board */}
      {Boolean(whole.gym?.sessions.length) && <div className="mt-6"><LiftHistory /></div>}
      <section id="records" className="scroll-mt-5">
      <SectionTitle>Personal records</SectionTitle>
      {trackedPrs.length > 0 ? (
        <p className="-mt-1 mb-3 text-footnote leading-relaxed text-ink3">
          Your best working set for each movement. A timed hold uses the seconds after its stop allowance. History also
          shows holds you did with a band, partner or foot support.
        </p>
      ) : null}
      {trackedPrs.length === 0 ? (
        <div className="rounded-card border border-dashed border-line-strong">
          <EmptyState icon="trophy" title="No records yet">
            Records appear as soon as you log sets.
          </EmptyState>
        </div>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
          {trackedPrs.map(({ ex, pr }) => (
            <li key={ex.id} className="px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-body font-medium text-ink">{ex.name}</div>
                  <div className="text-caption text-ink3">{ex.perSide ? 'Best single side · ' : ''}{fmtDate(pr.at)}</div>
                </div>
                <div className="shrink-0 font-display text-title2 font-semibold text-ink tnum">
                  {ex.type === 'hold' ? fmtHold(pr.value) : `${pr.value}`}
                  {ex.type === 'reps' ? <span className="text-footnote font-normal text-ink3"> reps</span> : null}
                </div>
              </div>
              {ex.perSide && <SideRecords exercise={ex} sessions={state.sessions} record={pr} />}
              {pr.bySurface && !ex.perSide ? (
                <div className="mt-2 space-y-1 border-t border-line pt-2">
                  {TRAINING_SURFACES.flatMap((item) => {
                    const mark = pr.bySurface?.[item.id]
                    return mark
                      ? [
                          <div key={item.id} className="flex items-center justify-between gap-2 text-caption">
                            <span className="text-ink3">{item.label}</span>
                            <span className="font-medium text-ink2 tnum">
                              {ex.type === 'hold' ? fmtHold(mark.value) : `${mark.value}`}
                            </span>
                          </div>,
                        ]
                      : []
                  })}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      </section>

      {/* Achievements */}
      <section id="achievements" className="scroll-mt-5">
      <SectionTitle
        right={<span className="text-footnote text-ink3 tnum">{lockedCount} still to earn</span>}
      >
        Achievements
      </SectionTitle>
      <div className="overflow-hidden rounded-card border border-line bg-surface">
        <div className="bg-accent-soft p-4">
          <div className="flex items-end justify-between gap-4">
            <div>
              <div className="text-caption font-semibold uppercase tracking-wider text-accent-text">Trophy cabinet</div>
              <div className="mt-1 font-display text-title1 font-semibold text-ink tnum">
                {unlockedCount} <span className="text-body font-normal text-ink3">of {achievementCards.length} earned</span>
              </div>
            </div>
            <Icon name="trophy" size={28} className="text-accent-text" />
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-line">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-500"
              style={{ width: `${(unlockedCount / Math.max(1, achievementCards.length)) * 100}%` }}
            />
          </div>
          {nextAchievementCards.length > 0 ? (
            <div className="mt-4">
              <div className="mb-2 text-caption font-medium text-ink3">Closest unlocks</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {nextAchievementCards.slice(0, 3).map(({ achievement, progress, ratio }) => (
                  <button
                    key={achievement.id}
                    onClick={() => setAchievementFilter('next')}
                    className="flex items-center gap-2.5 rounded-control border border-line bg-surface/75 p-2.5 text-left transition hover:border-line-strong"
                  >
                    <BadgeGlyph icon={achievement.icon} size={32} earned={false} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-footnote font-semibold text-ink">{achievement.name}</span>
                      <span className="mt-1 block h-1 overflow-hidden rounded-full bg-line">
                        <span className="block h-full rounded-full bg-accent" style={{ width: `${ratio * 100}%` }} />
                      </span>
                      {progress ? (
                        <span className="mt-1 block text-caption text-ink3 tnum">
                          {achievementProgressText(progress)}
                        </span>
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        <div className="flex gap-1 overflow-x-auto border-t border-line p-2">
          {([
            ['next', 'Next up', nextAchievementCards.length],
            ['earned', 'Earned', unlockedCount],
            ['locked', 'Locked', lockedCount],
            ['all', 'All', achievementCards.length],
          ] as const).map(([filter, label, count]) => (
            <button
              key={filter}
              onClick={() => setAchievementFilter(filter)}
              aria-pressed={achievementFilter === filter}
              className={`min-h-11 shrink-0 rounded-control px-3 text-footnote font-medium transition ${
                achievementFilter === filter ? 'bg-accent text-on-accent' : 'text-ink2 hover:bg-raised hover:text-ink'
              }`}
            >
              {label} <span className="ml-0.5 opacity-70 tnum">{count}</span>
            </button>
          ))}
        </div>
      </div>

      {visibleAchievementCards.length > 0 ? (
      <ul className="mt-3 divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
        {visibleAchievementCards.map(({ achievement: a, at, progress: prog }) => (
          <li key={a.id} className="flex items-center gap-3 px-4 py-3">
            <BadgeGlyph icon={a.icon} size={40} earned={!!at} />
            <div className="min-w-0 flex-1">
              <div className={`text-body font-medium ${at ? 'text-ink' : 'text-ink3'}`}>{a.name}</div>
              <div className="text-caption leading-snug text-ink3">{a.desc}</div>
              {!at && prog ? (
                <div className="mt-1.5">
                  <div className="h-1 overflow-hidden rounded-full bg-line">
                    <div
                      className="h-full rounded-full bg-accent/60"
                      style={{ width: `${Math.min(100, (prog.current / prog.target) * 100)}%` }}
                    />
                  </div>
                  <div className="mt-1 text-caption text-ink3 tnum">{achievementProgressText(prog)}</div>
                </div>
              ) : null}
            </div>
            {at ? <div className="shrink-0 text-caption font-medium text-accent-text">Earned {fmtDate(at)}</div> : null}
          </li>
        ))}
      </ul>
      ) : (
        <div className="mt-3 rounded-inner border border-dashed border-line-strong p-6 text-center text-footnote text-ink3">
          Nothing in this view yet — keep training and it will fill up.
        </div>
      )}
      </section>

      {/* History */}
      <section id="history" className="scroll-mt-5">
      <SectionTitle>History</SectionTitle>
      {history.length === 0 ? (
        <div className="rounded-card border border-dashed border-line-strong">
          <EmptyState icon="calendar" title="No sessions yet">
            Your session log will live here.
          </EmptyState>
        </div>
      ) : (
        <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
          {history.map((entry) => {
            if (entry.kind === 'gym') {
              const g = entry.session
              const sets = workingGymSets(g)
              return (
                <div key={`gym-${g.id}`}>
                  <button
                    onClick={() => setOpenGymId(g.id)}
                    aria-haspopup="dialog"
                    className="flex w-full items-center gap-3 p-4 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2.5">
                        <span className="text-body font-semibold text-ink">{g.name}</span>
                        <span className="rounded-full border border-line bg-raised px-2 py-0.5 text-caption font-medium text-ink3">
                          Gym
                        </span>
                        <span className="text-footnote text-ink3">
                          {fmtDate(g.startedAt)} · {fmtTime(g.startedAt)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-footnote text-ink2 tnum">
                        {sets} working set{sets === 1 ? '' : 's'} · {g.exercises.length} exercise
                        {g.exercises.length === 1 ? '' : 's'} · {fmtClock(gymDurationSec(g))}
                        {g.completion === 'partial' ? ' · finished early' : ''}
                      </div>
                    </div>
                    <Icon name="chevronR" size={16} className="shrink-0 text-ink3" />
                  </button>
                </div>
              )
            }
            const s = entry.session
            const places = skillSessionPlaces(s, whole.gym?.locations ?? [])
            const lifts = entry.lifts
            const gymPlace = lifts && whole.gym?.locations.find((p) => p.id === lifts.locationId)?.name
            if (gymPlace && !places.includes(gymPlace)) places.push(gymPlace)
            const working = workingSkillSets(s) + (lifts ? workingGymSets(lifts) : 0)
            const held = skillHoldSecOf(s.sets)
            const duration = sessionDurationSec(s) + (lifts ? gymDurationSec(lifts) : 0)
            const open = expanded === s.id
            const panelId = `session-${s.id}`
            return (
              <div key={s.id} data-session={s.id} className="">
                <button
                  onClick={() => setExpanded(open ? null : s.id)}
                  aria-expanded={open}
                  aria-controls={panelId}
                  className="flex w-full items-center gap-3 p-4 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2.5">
                      <span className="min-w-0 break-words text-body font-semibold text-ink">{skillSessionName(s)}</span>
                      {lifts && <span className="text-caption font-medium text-accent-text">Calisthenics + gym</span>}
                      <span className="text-footnote text-ink3">
                        {fmtDate(s.startedAt)} · {fmtTime(s.startedAt)}{places.length ? ` · ${places.join(' / ')}` : ''}
                      </span>
                    </div>
                    <div className="mt-0.5 text-footnote text-ink2 tnum">
                      {working} working set{working === 1 ? '' : 's'}
                      {held > 0 && ` · ${held}s skill hold time`}
                      {s.workoutName === 'Quick Log' && !s.quickName ? '' : ' · ' + fmtClock(duration)}
                      {lifts?.completion === 'partial' && ' · gym part finished early'}
                      {s.rpe ? ` · RPE ${s.rpe}` : ''}
                      {s.completion === 'partial' ? (
                        <span className="ml-1.5 rounded-full border border-line bg-raised px-2 py-0.5 text-caption font-medium text-ink3">
                          {lifts ? 'Calisthenics' : s.skippedRounds ? 'partial workout' : 'finished early'}
                          {s.plannedRounds ? ` · ${s.sets.length}/${s.plannedRounds} rounds` : ''}
                          {s.skippedRounds ? ` · ${s.skippedRounds} skipped` : ''}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Icon name="chevronD" size={16} className={`shrink-0 text-ink3 transition ${open ? 'rotate-180' : ''}`} />
                </button>
                {open ? (
                  <div id={panelId} className="border-t border-line px-4 pb-4 pt-3">
                    {lifts && <Button full variant="secondary" className="mb-3" onClick={() => setOpenGymId(lifts.id)}>
                      View gym sets · Part 2 <Icon name="chevronR" size={15} />
                    </Button>}
                    {s.notes ? <div className="mb-3 rounded-control bg-raised p-3 text-footnote italic text-ink2">“{s.notes}”</div> : null}
                    <div className="grid gap-1 sm:grid-cols-2">
                      {s.sets.map((set, i) => {
                        const ex = EXERCISE_BY_ID[set.exerciseId]
                        const tags = [
                          set.side ? (set.side === 'left' ? 'left' : 'right') : null,
                          set.surface ? surfaceLabel(set.surface) : null,
                          set.assist && set.assist !== 'none' ? ASSIST_LABEL[set.assist].toLowerCase() : null,
                          set.assistNote,
                          set.rpe !== undefined ? 'RPE ' + set.rpe : null,
                          set.timing?.method === 'edited' ? 'entered by hand' : null,
                          s.quickName && set.timing?.method === 'stopwatch' ? 'timed' : null,
                          set.timing?.method === 'interrupted' ? 'interrupted' : null,
                          set.endReason ? END_REASON_LABEL[set.endReason].toLowerCase() : null,
                          // What the set stands on: full evidence, or only the athlete's rating.
                          isQualifyingSet(set, set.exerciseId)
                            ? 'verified'
                            : verifiedReps(set) > 0
                              ? 'replay checked'
                              : set.form?.confirmed === true
                                ? `rated ${set.form.rating === 'broke' ? 'broke down' : set.form.rating}`
                                : null,
                        ].filter(Boolean)
                        return (
                          <div key={i} className="flex items-baseline justify-between gap-3 text-footnote">
                            <span className="min-w-0 text-ink2">
                              {ex?.name ?? set.exerciseId}
                              {tags.length ? <span className="ml-1.5 text-caption text-ink3">· {tags.join(' · ')}</span> : null}
                            </span>
                            <span className="shrink-0 text-ink tnum">
                              {set.kind === 'hold' ? fmtHold(set.value) : `${set.value} reps`}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                    <button
                      onClick={() => setConfirmDelete(s.id)}
                      className="mt-3 inline-flex min-h-11 items-center gap-1.5 text-footnote font-medium text-danger-text hover:text-danger-text"
                    >
                      <Icon name="trash" size={14} /> {lifts ? 'Delete calisthenics part' : 'Delete session'}
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
      </section>

      {/* A gym session opens where the gym keeps it: corrections and deletion included. */}
      <Sheet open={openGym !== undefined} onClose={() => setOpenGymId(null)} label="Gym session">
        {openGym ? <SessionDetail session={openGym} onClose={() => setOpenGymId(null)} /> : null}
      </Sheet>

      <Modal open={confirmDelete !== null} onClose={() => setConfirmDelete(null)} label="Delete session">
        <div className="p-6">
          <h2 className="font-display text-title2 font-semibold text-ink">
            {history.some((h) => h.kind === 'skill' && h.id === confirmDelete && h.lifts) ? 'Delete only the calisthenics part?' : 'Delete this session?'}
          </h2>
          <p className="mt-1.5 text-body text-ink2">
            Records, unlocks and achievements will be recalculated from the remaining history.
          </p>
          <div className="mt-5 flex gap-2.5">
            <button
              onClick={() => setConfirmDelete(null)}
              className="flex-1 rounded-control border border-line bg-surface py-3 text-body font-medium text-ink"
            >
              Keep it
            </button>
            <button
              onClick={() => {
                if (confirmDelete) dispatch({ type: 'DELETE_SESSION', id: confirmDelete })
                setConfirmDelete(null)
                setExpanded(null)
                pushToast('Session deleted.', 'info')
              }}
              className="flex-1 rounded-control bg-danger-solid py-3 text-body font-semibold text-white"
            >
              Delete
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

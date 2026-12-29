import { OutsideSkillLog } from '../components/OutsideSkillLog'
import { QuickSkillLog } from '../components/QuickSkillLog'
import { GymHub } from '../components/gym/GymHub'
import { conservative, GYM_DRAFT_KEY, loadDraft as loadGymDraft } from '../lib/gym/draft'
import { weekForChoice } from '../lib/plan/currentWeek'
import { TodayPlanCard, type GymEntry } from '../components/plan/TodayPlanCard'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { Section, SkillId, Workout, WorkoutRequest } from '../types'
import { useStore } from '../lib/store'
import {
  TEMPLATES,
  templatesFor,
  describeBlock,
  describeTarget,
  primaryTargetBlock,
  countRounds,
  maximalHoldBlockedReason,
  finalizeFromPlan,
  isPainSafe,
  isRecommendedRequest,
  planForToday,
} from '../data/workouts'
import { missingKit, SKILLS } from '../data/skills'
import {
  activeSkills,
  stepOfSkill,
} from '../lib/skills'
import { EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { Icon } from '../components/Icon'
import { MainTarget, Modal, SectionTitle } from '../components/ui'
import { kitNeedsPhrase } from '../data/equipment'
import { ladderStatus } from '../lib/repLadder'
import { STRATEGY_BY_ID } from '../lib/coach'
import { useToday } from '../lib/useToday'
import { WeekPlanCard } from '../components/WeekPlanCard'
import { skillDayKitNote } from '../components/weekPlanCopy'
import type { TodayPlan } from '../lib/plan/planner'
import { useTodayChoice } from '../lib/plan/todayChoice'
import { useDayMarks, type DayMarks } from '../lib/plan/nextBlock'
import { insideRestRule } from '../lib/plan/planner'
import { atPlanPlace, calisthenicsCardLabel, calisthenicsRequest, dayStage, homeToday, trainedToday, withRestFlag } from '../lib/plan/screens'
import { usePlanClock } from '../lib/plan/usePlanClock'
import { becamePainSafe, maxTestOffered } from '../lib/plan/screens'
import { Button, SegmentedControl } from '../components/ds'

const SkillSessionBuilder = lazy(() => import('../components/SkillSessionBuilder'))
const RoutineLibrary = lazy(() => import('../components/RoutineLibrary'))

function BuildSession({ startWorkout, placeId, gymOnly }: {
  startWorkout: (request: WorkoutRequest) => void; placeId?: string; gymOnly?: boolean
}) {
  const [open, setOpen] = useState(false)
  return <>
    <Button onClick={() => setOpen(true)}>
      <Icon name="layers" size={17} /> {gymOnly ? 'Build a calisthenics session' : 'Build a session'}
    </Button>
    {open && <Suspense fallback={<p role="status" className="text-footnote text-ink2">Opening builder…</p>}>
      <SkillSessionBuilder startWorkout={startWorkout} placeId={placeId} onClose={() => setOpen(false)} />
    </Suspense>}
  </>
}

const SECTION_LABEL: Record<Section, string> = {
  warmup: 'Warm-up',
  main: 'Main',
  strength: 'Strength',
  core: 'Core',
  cooldown: 'Cooldown',
}

/**
 * Whether the hero card may offer a whole calisthenics session as the day's.
 * On a gym day it is only an alternative to the gym, and once a skill session
 * is saved today — the opener — the day is the lifts: a second full planche
 * session (~45 min, 28 sets) was offered right after the opener while Home
 * said "go to the lifts". Read from the same day stage Home reads.
 */
export function offersCalisthenicsInstead(
  state: Parameters<typeof dayStage>[0],
  plan: TodayPlan,
  now: number,
  marks: DayMarks,
): boolean {
  if (dayStage(state, plan, now, marks) === 'lifts-next') return false
  if (homeToday(plan) === 'gym') {
    const done = trainedToday(state, now)
    if (done && done.skill) return false
  }
  return true
}

function WorkoutTarget({ workout }: { workout: Workout }) {
  const target = primaryTargetBlock(workout)
  if (!target) return null
  return (
    <MainTarget
      name={EXERCISE_BY_ID[target.exerciseId].name}
      target={describeTarget(target)}
      detail={describeBlock(target)}
    />
  )
}

/** Request identity for the preview, so a fresh decision is made per card. */
function requestKey(request: WorkoutRequest): string {
  return `${request.source}:${request.templateId ?? ''}:${request.stepId ?? ''}:${request.minutes ?? ''}:${(request.skills ?? []).join('+')}:${request.focus ?? ''}`
}

function SkillsTrain({ startWorkout, quickResumeId, onQuickClose }: {
  startWorkout: (request: WorkoutRequest) => void; quickResumeId?: string; onQuickClose?: () => void
}) {
  const { state } = useStore()
  const [previewRequest, setPreviewRequest] = useState<WorkoutRequest | null>(null)
  const todayKey = useToday()
  // The coarse clock re-plans a screen left open: pain, joints and the rest rule run in hours.
  const clock = usePlanClock()

  // One plan for every card on the screen, decided for today. Each card shows
  // what would actually run — after equipment, readiness and capacity — not
  // the template as written.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const plan = useMemo(() => planForToday(state, Date.now()), [state, todayKey, clock])
  // The skills the athlete trains, and which of them can train with the kit
  // listed: a skill waiting for a bar is not offered a session.
  const skills = activeSkills(state)
  const [choice] = useTodayChoice(todayKey)
  const kit = atPlanPlace(state, { source: 'auto' }, choice.placeId).kit ?? state.profile.equipment
  const trainable = skills.filter((skill) => missingKit(skill, kit, stepOfSkill(state, skill)).length === 0)
  const [testPick, setTestPick] = useState<SkillId | null>(null)
  const testable = skills.filter((skill) => !maximalHoldBlockedReason(state, plan,
    atPlanPlace(state, { source: 'test', stepId: stepOfSkill(state, skill) }, choice.placeId)))
  const testSkill = testPick && testable.includes(testPick) ? testPick : (testable[0] ?? skills[0])
  const [mix, setMix] = useState<SkillId[]>([])
  const mixed = mix.filter((skill) => trainable.includes(skill))
  // The recommended session is the skill block of today's plan — its minutes
  // and its skills — the same request the Today card starts, so the two cards
  // never show different sessions (35 minutes there once read ~42 here).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  // Today's choice ("Rather do … today?", "I have X min") is one for every screen.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const dayPlan = weekForChoice(state, choice).days[0].plan
  // A skill picked here still outranks the plan, but a pick inside the athlete's rest rule says so.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const restNotes = useMemo(() => new Map(activeSkills(state).map((skill) => [skill, insideRestRule(state, [skill], Date.now())])), [state, todayKey, clock])
  const marks = useDayMarks(todayKey)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const offerHero = useMemo(() => offersCalisthenicsInstead(state, dayPlan, Date.now(), marks), [state, dayPlan, todayKey, clock, marks])
  const recommended: WorkoutRequest = useMemo(
    () =>
      // Only a calisthenics day's own block is today's calisthenics session: on a
      // gym day the skill block is the gym's opener, not this card.
      dayPlan.kind === 'calisthenics' && dayPlan.skill && !dayPlan.skill.opener
        ? // Built where the plan has it (a lever day at the gym with the bar), or where the athlete said they are.
          calisthenicsRequest(state, dayPlan.skill, choice.placeId)
        : { source: 'auto' },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dayPlan, choice.placeId],
  )
  /** A picked skill day inside the rest rule says so on its request, in the preview and on Start alike. */
  const restFlagged = (request: WorkoutRequest, now: number): WorkoutRequest =>
    request.skills?.length && !isRecommendedRequest(request) && requestKey(request) !== requestKey(recommended)
      ? withRestFlag(request, insideRestRule(state, request.skills, now))
      : request
  const finalized = useMemo(() => {
    const now = Date.now()
    // Built where the athlete is: the active place's kit beside their own (a lever day at a gym with a bar).
    const build = (request: WorkoutRequest) => finalizeFromPlan(state, atPlanPlace(state, restFlagged(request, now), choice.placeId, now), plan, now).workout
    return {
      today: build(recommended),
      templates: new Map(TEMPLATES.map((t) => [t.id, build({ source: 'template', templateId: t.id })])),
      build,
    }
  }, [state, plan, recommended, choice.placeId, todayKey])
  const today = finalized.today
  // What the recommended session trains once the rails have run — none of the
  // skills on a pain-safe day — for the week card's sentence about today.
  const todaySkills = isPainSafe(today) ? [] : (today.lineup?.map((entry) => entry.skill) ?? today.skills)
  const step = STEP_BY_ID[stepOfSkill(state, testSkill)]
  const testRequest = atPlanPlace(state, { source: 'test', stepId: step.id }, choice.placeId)
  const showTest = testable.length > 0 && maxTestOffered(state, null)
  const formCheck = showTest && conservative(state.profile) ? finalized.build(testRequest) : null
  const preview: Workout | null = useMemo(
    () =>
      previewRequest
        ? // Only the plain recommended request may reuse the session built for
          // the card above. Anything chosen — skills, a time budget — is built
          // from the request itself, the same way Start builds it.
          isRecommendedRequest(previewRequest) || requestKey(previewRequest) === requestKey(recommended)
          ? finalized.today
          : previewRequest.source === 'template' && previewRequest.templateId
            ? (finalized.templates.get(previewRequest.templateId) ?? finalized.build(previewRequest))
            : finalized.build(previewRequest)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [previewRequest && requestKey(previewRequest), finalized, recommended],
  )
  // An explicit pick of skills (a skill day, your own mix) inside the rest rule says so in its preview too.
  const previewRest =
    previewRequest?.skills?.length && !isRecommendedRequest(previewRequest) && requestKey(previewRequest) !== requestKey(recommended)
      ? (insideRestRule(state, previewRequest.skills, Date.now())?.text ?? null)
      : null
  // One card per trained skill, and one more for each rep ladder it has. Each
  // is only a request: the preview and Start build it the way every workout is.
  const skillDays = skills.flatMap((skill) => {
    const def = SKILLS[skill]
    // The kit where the athlete is: their own and the active place's (`placeKit`), as the session is built.
    const needsList = missingKit(skill, kit, stepOfSkill(state, skill))
    const needs = needsList.length ? kitNeedsPhrase(needsList) : null
    const rest = restNotes.get(skill)?.text ?? null
    const days: { key: string; skill: SkillId; title: string; line: string; needs: string | null; rest: string | null; request: WorkoutRequest }[] = [
      {
        key: skill,
        skill,
        title: `${def.holdName[0].toUpperCase()}${def.holdName.slice(1)} day`,
        line: `${def.tagline} Now: ${STEP_BY_ID[stepOfSkill(state, skill)].name}.`,
        needs,
        rest,
        request: { source: 'auto', skills: [skill] },
      },
    ]
    if (def.ladder) {
      const status = ladderStatus(state, skill)
      days.push({
        key: `${skill}-ladder`,
        skill,
        title: `${def.ladder.name} day`,
        line: status?.pikePreparation
          ? 'Two sets of knee-supported pike presses build toward your first full rep, with short handstand practice.'
          : status
          ? `The ${def.ladder.name.toLowerCase()} line comes first: ${EXERCISE_BY_ID[status.rung.exerciseId]?.name ?? status.rung.exerciseId} for about five sets, the hold as short practice.`
          : def.ladder.summit,
        needs,
        rest,
        request: { source: 'auto', skills: [skill], focus: 'ladder' },
      })
    }
    return days
  })

  return (
    <div className="animate-rise">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-[28px] font-bold text-ink">Train</h1>
          <p className="mt-0.5 text-body text-ink2">Guided sessions with timers, rest and automatic logging.</p>
        </div>
        <div className="grid w-full grid-cols-[2fr_3fr] gap-2 max-sm:[&>button:first-child]:col-span-2 max-sm:[&>button]:justify-center max-sm:[&>button]:px-2 sm:flex sm:w-auto sm:flex-wrap">
          <BuildSession key={'build-' + state.epoch} startWorkout={startWorkout} placeId={choice.placeId} />
          <QuickSkillLog key={state.epoch} resumeId={quickResumeId} onClose={onQuickClose} />
          <OutsideSkillLog key={'outside-' + state.epoch} />
        </div>
      </div>

      {/* Recommended */}
      <div className="mt-5 grid gap-3 lg:grid-cols-3">
        {offerHero ? (
        <button
          onClick={() => setPreviewRequest(recommended)}
          className={`card-int card-sheen group relative overflow-hidden rounded-card border border-accent/25 bg-surface p-6 text-left shadow-card hover:border-accent/50 ${showTest ? 'lg:col-span-2' : 'lg:col-span-3'}`}
        >
          <div className="pointer-events-none absolute -right-8 -top-12 h-44 w-44 rounded-full bg-accent-soft blur-2xl" />
          <div className="relative">
            <div className="flex items-center gap-2 text-footnote font-semibold uppercase tracking-wider text-accent-text">
              <Icon name="bolt" size={14} /> {calisthenicsCardLabel(dayPlan)}
            </div>
            <div className="mt-1.5 font-display text-[22px] font-bold text-ink">{today.name}</div>
            <p className="mt-1 max-w-lg text-body leading-relaxed text-ink2">{today.focus}</p>
            {today.lineup && today.lineup.length > 1 ? (
              <ul className="mt-2 max-w-lg space-y-1">
                {today.lineup.map((entry) => (
                  <li key={entry.skill} className="text-footnote leading-relaxed text-ink3">
                    <span className="font-semibold text-ink2">{SKILLS[entry.skill].name}</span> — {entry.reason}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center gap-2 text-footnote text-ink2">
              {today.strategy ? (
                <span className="rounded-full border border-accent/30 bg-accent-soft px-3 py-1 font-semibold text-accent-text">
                  {STRATEGY_BY_ID[today.strategy].name}
                </span>
              ) : null}
              <span className="rounded-full border border-line bg-raised px-3 py-1 tnum">~{today.minutes} min</span>
              <span className="rounded-full border border-line bg-raised px-3 py-1 tnum">
                {countRounds(today.blocks)} sets
              </span>
              {[...new Set(today.blocks.map((b) => b.section))].map((s) => (
                <span key={s} className="rounded-full border border-line bg-raised px-3 py-1">
                  {SECTION_LABEL[s]}
                </span>
              ))}
            </div>
          </div>
        </button>
        ) : null}
        {showTest ? (
        <div className="card-int group rounded-card border border-line bg-surface p-6 text-left shadow-card">
          <div className="flex items-center gap-2 text-footnote font-semibold uppercase tracking-wider text-ink3">
            <Icon name="target" size={14} /> {formCheck ? 'Skill practice' : 'Test day'}
          </div>
          {testable.length > 1 ? (
            <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Skill to test">
              {testable.map((skill) => (
                <button
                  key={skill}
                  aria-pressed={skill === testSkill}
                  onClick={() => setTestPick(skill)}
                  className={`min-h-11 rounded-full border px-3 py-1 text-footnote font-semibold transition ${
                    skill === testSkill ? 'border-transparent bg-accent text-on-accent' : 'border-line bg-raised text-ink2 hover:text-ink'
                  }`}
                >
                  {SKILLS[skill].short}
                </button>
              ))}
            </div>
          ) : null}
          <div className="mt-1.5 font-display text-[22px] font-bold text-ink">{formCheck ? 'Form check' : 'Max Test'}</div>
          <p className="mt-1 text-body leading-relaxed text-ink2">
            {formCheck ? formCheck.focus : <>{EXERCISE_BY_ID[step.keyExerciseId].perSide ? 'Two fresh attempts per side' : 'Three fresh attempts'} at
            the {EXERCISE_BY_ID[step.keyExerciseId].name.toLowerCase()}. A verified{' '}
            <span className="font-semibold text-ink tnum">{step.unlockSec}s</span> unlocks the next step.</>}
          </p>
          <button
            onClick={() => setPreviewRequest(testRequest)}
            className="mt-4 inline-flex min-h-11 items-center gap-1.5 rounded-control border border-line bg-raised px-3.5 py-2 text-body font-medium text-accent-text transition hover:border-line-strong"
          >
            {formCheck ? 'Preview form check' : 'Test yourself'} <Icon name="arrowR" size={15} />
          </button>
        </div>
        ) : null}
      </div>

      {/* The athlete's own week — which day is for which skill — above the
          one-off choice of skills for today. */}
      <WeekPlanCard className="mt-4" sessionSkills={todaySkills} />

      {/* Skill days: one full session for one skill, whatever its priority. */}
      <SectionTitle>Skill days</SectionTitle>
      <p className="-mt-1 mb-3 text-footnote leading-relaxed text-ink3">
        A full session for one skill: its hold first, then the strength work behind it. It is the same session the
        coach would build with that skill leading.
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {skillDays.map((day) => (
          <button
            key={day.key}
            disabled={day.needs !== null}
            onClick={() => setPreviewRequest(day.request)}
            className="card-int rounded-inner border border-line bg-surface p-5 text-left shadow-card disabled:cursor-not-allowed disabled:opacity-60"
          >
            <div className="font-display text-title3 font-semibold text-ink">{day.title}</div>
            <p className="mt-1 text-footnote leading-relaxed text-ink2">{day.line}</p>
            {day.needs !== null ? (
              <p className="mt-1.5 text-caption font-medium text-ink3">
                {skillDayKitNote(
                  day.skill,
                  day.needs,
                  state.profile.equipment,
                  state.gym?.locations ?? [],
                  state.gym?.locations.find((l) => l.id === state.gym?.activeLocationId)?.name,
                  stepOfSkill(state, day.skill),
                )}
              </p>
            ) : day.rest ? (
              <p className="mt-1.5 text-caption font-medium text-ink2">{day.rest}</p>
            ) : null}
          </button>
        ))}
      </div>

      {/* Everything that is not one session or one skill. */}
      <details className="group mt-6 rounded-inner border border-line bg-surface shadow-card">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-5 py-3 text-body font-semibold text-ink">
          More sessions
          <span className="text-footnote font-normal text-ink3">Focused sessions · your own mix</span>
        </summary>
        <div className="px-5 pb-5">
      {trainable.length > 1 ? (
        <>
          <SectionTitle>Choose skills for one session</SectionTitle>
          <div className="rounded-inner border border-line bg-surface p-5 shadow-card">
            <p className="text-footnote leading-relaxed text-ink2">
              The recommended session picks these for you by priority and by what has gone longest untrained. To
              train something else today, pick it here — one skill for a session built around it, or several in the
              order you tap them.
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Skills for a session of your own">
              {trainable.map((skill) => {
                const position = mixed.indexOf(skill)
                const on = position >= 0
                return (
                  <button
                    key={skill}
                    aria-pressed={on}
                    onClick={() => setMix((current) => (on ? current.filter((id) => id !== skill) : [...current, skill]))}
                    className={`min-h-11 rounded-full border px-3.5 py-1.5 text-footnote font-semibold transition ${
                      on ? 'border-transparent bg-accent text-on-accent' : 'border-line bg-raised text-ink2 hover:text-ink'
                    }`}
                  >
                    {on ? `${position + 1}. ` : ''}
                    {SKILLS[skill].name}
                  </button>
                )
              })}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                onClick={() => setPreviewRequest({ source: 'auto', skills: mixed })}
                disabled={mixed.length === 0}
                className="inline-flex min-h-11 items-center gap-2 disabled:opacity-40"
              >
                <Icon name="play" size={15} /> Preview this session
              </Button>
              <span className="text-footnote leading-relaxed text-ink3">
                {mixed.length === 0
                  ? 'Nothing picked.'
                  : mixed.length === 1
                    ? `${SKILLS[mixed[0]].name} on its own — the full session for that skill.`
                    : `${SKILLS[mixed[0]].name} leads; the rest follow in the order picked.`}
              </span>
            </div>
            {skills.length > trainable.length ? (
              <p className="mt-3 text-footnote leading-relaxed text-ink3">
                Not listed: {skills.filter((skill) => !trainable.includes(skill)).map((skill) => SKILLS[skill].name).join(', ')} —
                waiting for kit. Add it under Settings → Equipment.
              </p>
            ) : null}
          </div>
        </>
      ) : null}

      <SectionTitle>Focused sessions</SectionTitle>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {templatesFor(state).map((t) => {
          const built = finalized.templates.get(t.id) ?? t
          const changed = Boolean(built.adjustments?.length) || built.id !== t.id
          return (
            <button
              key={t.id}
              onClick={() => setPreviewRequest({ source: 'template', templateId: t.id })}
              className="card-int rounded-inner border border-line bg-surface p-5 text-left shadow-card"
            >
              <div className="flex items-baseline justify-between gap-2">
                <div className="font-display text-title3 font-semibold text-ink">{t.name}</div>
                <div className="shrink-0 text-footnote text-ink3 tnum">~{built.minutes} min</div>
              </div>
              <p className="mt-1 text-footnote leading-relaxed text-ink2">{t.focus}</p>
              {changed ? (
                <p className="mt-1.5 text-caption font-medium text-accent-text">Adjusted for today — see preview</p>
              ) : null}
            </button>
          )
        })}
      </div>
        </div>
      </details>

      {/* Workout preview */}
      <Modal
        open={preview !== null}
        onClose={() => setPreviewRequest(null)}
        label={preview ? `${preview.name} workout preview` : 'Workout preview'}
        wide
      >
        {preview ? (
          <div className="p-6 sm:p-7">
            <div className="pr-10">
              <h2 className="font-display text-[22px] font-bold text-ink">{preview.name}</h2>
              <p className="mt-1 text-body text-ink2">{preview.focus}</p>
              {previewRest ? <p className="mt-2 rounded-inner border border-line bg-raised p-3 text-footnote leading-relaxed text-ink2">{previewRest}</p> : null}
              {becamePainSafe(previewRequest, preview, isPainSafe) ? (
                <p className="mt-2 rounded-inner border border-line bg-raised px-3 py-2 text-footnote text-ink2">
                  Today’s joint report turned this {(previewRequest?.skills ?? []).map((s) => SKILLS[s].name.toLowerCase()).join(' and ')} day into the
                  pain-safe session; the skill work comes back once the report clears.
                </p>
              ) : null}
              {preview.lineup && preview.lineup.length > 1 ? (
                <ul className="mt-2 space-y-1">
                  {preview.lineup.map((entry) => (
                    <li key={entry.skill} className="text-footnote leading-relaxed text-ink3">
                      <span className="font-semibold text-ink2">{SKILLS[entry.skill].name}</span> — {entry.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="mt-2 text-footnote text-ink3 tnum">
                ~{preview.minutes} min · {countRounds(preview.blocks)} sets
              </div>
            </div>
            {preview.adjustments?.length ? (
              <div className="mt-3 rounded-inner border border-accent/30 bg-accent-soft px-4 py-3">
                <div className="text-caption font-bold uppercase tracking-wider text-accent-text">Adjusted for today</div>
                <ul className="mt-1 space-y-1 text-footnote leading-relaxed text-ink">
                  {preview.adjustments.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <WorkoutTarget workout={preview} />
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {[...new Set(preview.blocks.map((b) => b.section))].map((sec) => (
                <div key={sec} className="rounded-inner border border-line bg-raised p-4">
                  <div className="mb-2 text-caption font-semibold uppercase tracking-wide text-ink3">
                    {SECTION_LABEL[sec]}
                  </div>
                  <div className="space-y-1.5">
                    {preview.blocks
                      .filter((b) => b.section === sec)
                      .map((b, i) => {
                        const ex = EXERCISE_BY_ID[b.exerciseId]
                        const owner = (preview.skills?.length ?? 1) > 1 && sec !== 'warmup' && sec !== 'cooldown' ? b.skill : undefined
                        return (
                          <div key={i} className="flex items-baseline justify-between gap-3 text-body">
                            <span className="text-ink">
                              {ex.name}
                              {owner ? (
                                <span className="ml-2 whitespace-nowrap rounded-full border border-line px-2 py-0.5 text-caption font-medium text-ink3">
                                  {SKILLS[owner].short}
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
            <Button size="lg"
              onClick={() => {
                const request = previewRequest
                setPreviewRequest(null)
                // The request, not this preview: the session is decided again
                // at the moment it starts, with whatever is true then.
                if (request) startWorkout(atPlanPlace(state, restFlagged(request, Date.now()), choice.placeId))
              }}
              className="mt-5 flex w-full items-center justify-center gap-2 "
            >
              <Icon name="play" size={17} /> Start
            </Button>
          </div>
        ) : null}
      </Modal>

      <div className="mt-8 rounded-inner border border-line bg-surface/60 p-4 text-footnote leading-relaxed text-ink3">
        <span className="font-semibold text-ink2">Safety note:</span> prepare before loading, keep most holds a little
        shy of failure, and back off at the first sign of elbow or wrist pain — coaching conventions rather than tested
        rules. This app is a training log, not medical advice.
      </div>
    </div>
  )
}

const TRAIN_MODE_KEY = 'planchelab.trainMode'

/**
 * Train: skills and gym side by side (Fitness Lab). The skill side is the
 * coach's session exactly as before; the gym side builds from the place the
 * athlete is at. Which one shows is remembered per device.
 */
export function Train({ startWorkout, entryPreset, onEntryUsed, onGymWorkoutChange, quickResumeId, onQuickClose }: {
  startWorkout: (request: WorkoutRequest) => void
  entryPreset?: GymEntry | null
  onEntryUsed?: () => void
  onGymWorkoutChange?: (open: boolean) => void
  quickResumeId?: string
  onQuickClose?: () => void
}) {
  const { state } = useStore()
  const gymOnly = state.gym?.prefs?.goals.skills === 0
  type Mode = 'skills' | 'gym' | 'routines'
  const [mode, setMode] = useState<Mode>(() => {
    if (entryPreset) return 'gym'
    if (quickResumeId) return gymOnly ? 'gym' : 'skills'
    try {
      const last = localStorage.getItem(TRAIN_MODE_KEY)
      return last === 'routines' ? last : gymOnly || last === 'gym' ? 'gym' : 'skills'
    } catch {
      return gymOnly ? 'gym' : 'skills'
    }
  })
  const [gymPreset, setGymPreset] = useState<GymEntry | null>(null)
  const choose = (m: Mode) => {
    setMode(m)
    try {
      localStorage.setItem(TRAIN_MODE_KEY, m)
    } catch {
      // A per-device convenience only.
    }
  }
  const startGym = (preset: GymEntry) => {
    choose('gym')
    setGymPreset(preset)
  }
  const shown = entryPreset ? 'gym' : quickResumeId ? (gymOnly ? 'gym' : 'skills') : gymOnly && mode === 'skills' ? 'gym' : mode
  const [openGym, setOpenGym] = useState(() => loadGymDraft(state.epoch))
  useEffect(() => {
    const refresh = (e?: StorageEvent) => {
      if (!e || e.key === null || e.key === GYM_DRAFT_KEY) setOpenGym(loadGymDraft(state.epoch))
    }
    refresh()
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [state.epoch, shown, state.gym?.sessions])
  return (
    <div>
      <SegmentedControl<Mode>
        className="mx-auto mb-4 max-w-md max-sm:[&>button]:px-1"
        label="What to train"
        value={shown}
        onChange={choose}
        options={[
          ...(!gymOnly ? [{ value: 'skills' as const, label: 'Calisthenics' }] : []),
          { value: 'gym', label: 'Gym' },
          { value: 'routines', label: 'Routines' },
        ]}
      />
      <TodayPlanCard openGym={state.gym && shown !== 'gym' ? openGym : null}
        startWorkout={startWorkout} onStartGym={startGym} continuationOnly={shown === 'routines'}
        onSwitch={(k) => choose(k === 'gym' ? 'gym' : 'skills')} />
      {gymOnly && shown === 'gym' && <div className="mb-4 flex flex-wrap justify-end gap-2">
        <BuildSession key={'build-' + state.epoch} startWorkout={startWorkout} gymOnly />
        <QuickSkillLog key={state.epoch} gymOnly resumeId={quickResumeId} onClose={onQuickClose} />
      </div>}
      {shown === 'routines' ? (
        <Suspense fallback={<p role="status">Opening routines…</p>}>
          <RoutineLibrary key={state.epoch} startWorkout={startWorkout} startGym={startGym} showGym={() => choose('gym')} />
        </Suspense>
      ) : shown === 'skills' ? (
        <SkillsTrain startWorkout={startWorkout} quickResumeId={quickResumeId} onQuickClose={onQuickClose} />
      ) : (
        <GymHub preset={entryPreset ?? gymPreset} onWorkoutChange={onGymWorkoutChange} onPresetUsed={() => {
          setGymPreset(null)
          if (entryPreset) {
            choose('gym')
            onEntryUsed?.()
          }
        }} startWorkout={startWorkout} />
      )}
    </div>
  )
}

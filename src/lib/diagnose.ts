import type { AppState } from '../types'
import { STEP_BY_ID } from '../data/progressions'
import { EXERCISE_BY_ID } from '../data/exercises'
import { forecastUnlock, MIN_FORECAST_POINTS, mostlyFloors, noiseSentence, qualifyingSeries } from './forecast'
import { conservative } from './gym/draft'
import { readSignals } from './signals'
import { diagnosePlateau, PLATEAU_MIN_DAYS, type PlateauVerdict } from './plateau'
import { fmtWeight } from './units'
import { wholeState } from './skills'
import { dayKey } from './time'

const WEEK_MS = 7 * 86_400_000

/**
 * Training days a week, skill and gym alike — what the weekly goal counts — over
 * the last four weeks, divided by the time actually trained (at least a week),
 * like `sessionsPerWeek`. The frequency cause once compared one skill's
 * sessions with a goal that counts gym days too, so an athlete keeping a goal
 * of four with two skill days and two gym days read "training less than you
 * planned".
 */
export function trainingDaysPerWeek(state: AppState, now: number): number {
  const whole = wholeState(state)
  const times = [
    ...whole.sessions.filter((s) => s.workoutKind !== 'micro').map((s) => s.startedAt),
    ...(whole.gym?.sessions ?? []).map((s) => s.startedAt),
  ].filter((t) => t <= now)
  if (!times.length) return 0
  const days = new Set(times.filter((t) => t > now - 4 * WEEK_MS).map((t) => dayKey(t)))
  const weeks = Math.min(4, Math.max(1, (now - Math.min(...times)) / WEEK_MS))
  return days.size / weeks
}

/**
 * "Why am I stuck?" on the Progress screen.
 *
 * Whether the key hold has stalled, and why, is `diagnosePlateau` — the verdict
 * the coach acts on and Home shows. This screen used to run an older detector of
 * its own on the stopwatch series, so the two screens could disagree about
 * whether you were stuck at all, and it reported a rate even through noise too
 * wide to read one from.
 *
 * What stays here is what the plateau module does not do: habits in the log
 * worth tightening while things are still moving. Each is listed only when the
 * log supports it, and one that the plateau verdict already names is left to
 * that verdict rather than said twice.
 */

export interface Cause {
  id: string
  title: string
  detail: string
  fix: string
  severity: 'high' | 'medium' | 'low'
}

/**
 * Where the key hold stands. `insufficient` and `noisy` are the "don't know"
 * answers, and both are reachable: a rate is only claimed when there is enough
 * verified history and the swing between sessions is narrower than the trend.
 */
export type ProgressStatus = 'insufficient' | 'noisy' | 'progressing' | 'stalled' | 'regressing'

export interface Diagnosis {
  status: ProgressStatus
  /** The plateau verdict, when the key hold has stalled or is going backwards. */
  plateau: PlateauVerdict | null
  /** Seconds a week on the key hold — only when `status` is `progressing`. */
  gainPerWeek: number | null
  causes: Cause[]
  summary: string
}

/** How each camera flag reads in a sentence. */
const FLAG_PHRASE: Record<string, string> = {
  arms: 'elbows not fully locked',
  sag: 'hips dropping below the line',
  pike: 'hips riding high',
  lean: 'not enough forward lean',
  knees: 'bent knees',
  closed: 'hips not opening',
  shrug: 'shrugged shoulders',
}

/**
 * @param plateau the verdict already computed for this state (the coach's
 *   `plan.plateau`), so the screen shows exactly what the plan acted on. Left
 *   out, it is computed here.
 */
export function diagnose(state: AppState, now = Date.now(), plateau?: PlateauVerdict | null): Diagnosis {
  const sig = readSignals(state, now)
  const verdict = plateau === undefined ? diagnosePlateau(state, sig, now) : plateau
  const step = STEP_BY_ID[state.stepId]
  const keyName = (EXERCISE_BY_ID[step.keyExerciseId]?.name ?? step.name).toLowerCase()

  // The rate and its evidence gates are the unlock forecast's — verified holds,
  // recent pace — so Progress never says "too early to call" while Home quotes
  // a range from the same log, or quotes a different pace for the same climb.
  const forecast = forecastUnlock(state, state.stepId, now, sig)
  // "Too early" is the wrong reason for an athlete with a month of sessions and
  // nothing verified: the evidence is missing, not young.
  const keySessions = state.sessions.filter((s) =>
    s.sets.some((set) => set.exerciseId === step.keyExerciseId && set.section === 'main' && set.value > 0),
  ).length
  const verifiedSeries = qualifyingSeries(state, state.stepId)
  const verified = verifiedSeries.length
  // Verified, but mostly stopped at the call: the record exists and says "at
  // least this much", so the gap is a measurement, not time.
  const floorsOnly = mostlyFloors(verifiedSeries)
  const unverified = keySessions >= MIN_FORECAST_POINTS && verified < MIN_FORECAST_POINTS
  // Missing evidence has two very different causes. Someone who has never
  // filmed needs telling to film; someone who films every set and is told to
  // "film a set" is being told the wrong thing — what they need is the reason
  // their filmed sets are not passing.
  const filmedKeySets = state.sessions.flatMap((s) =>
    s.sets.filter((set) => set.exerciseId === step.keyExerciseId && set.section === 'main' && set.form?.auto),
  )
  const flagCounts = new Map<string, number>()
  for (const set of filmedKeySets)
    for (const issue of set.form!.auto!.issues) flagCounts.set(issue, (flagCounts.get(issue) ?? 0) + 1)
  const topFlag = [...flagCounts.entries()].sort((a, b) => b[1] - a[1])[0]

  // Noise is one reading for both screens: the forecast refuses on it, so
  // Progress reports the same swing Home does.
  const swing = forecast.kind === 'noisy' ? forecast.variability : sig.variability
  const status: ProgressStatus = verdict
    ? verdict.status
    : forecast.kind === 'insufficient'
      ? 'insufficient'
      : forecast.kind === 'noisy' || sig.noisy
        ? 'noisy'
        : forecast.kind === 'ready' || forecast.kind === 'range'
          ? 'progressing'
          : // Flat or barely moving, but not yet long enough for a plateau to be
            // called: say that, rather than either "progressing" or "stuck".
            'insufficient'
  const gainPerWeek = status === 'progressing' && forecast.kind === 'range' ? forecast.ratePerWeek : null
  const named = verdict?.cause

  const causes: Cause[] = []

  // Gated on evidence: one honestly-rated set on day one should not greet a
  // new athlete with a red high-severity warning.
  if (named !== 'form-limited' && sig.formRatedCount >= 4 && (sig.formDegrading || (sig.formCleanRate ?? 1) < 0.55)) {
    causes.push({
      id: 'form',
      title: 'Form is slipping',
      detail:
        sig.formCleanRate !== null
          ? `Only ${Math.round(sig.formCleanRate * 100)}% of your recent main sets were rated clean.`
          : 'Your ratings show the position breaking down under load.',
      fix: 'Ease the target until the sets come out clean, and count only the clean seconds. Film one from the side to see where the position goes.',
      severity: 'high',
    })
  }

  const trainingDays = trainingDaysPerWeek(state, now)
  if (named !== 'under-stimulated' && trainingDays < state.settings.weeklyGoal * 0.7 && state.sessions.length >= 6) {
    causes.push({
      id: 'frequency',
      title: 'Training less than you planned',
      detail: `You have averaged ${trainingDays.toFixed(1)} training days a week against a goal of ${state.settings.weeklyGoal}.`,
      fix: 'Coaches generally favour frequent, shorter sessions for a skill — a short session you do beats a long one you keep skipping. Try the 15-minute version on busy days.',
      severity: 'medium',
    })
  }

  if (named !== 'under-recovered' && (sig.lastLoadedRpe ?? 0) >= 9 && sig.daysSinceLoaded <= 1) {
    causes.push({
      id: 'recovery',
      title: 'Training hard on short rest',
      detail: 'Your last hard session was RPE 9+ and you are back within a day.',
      fix: 'The coach makes a day like this a technique day. A genuine rest day or a technique day between hard sessions means each hard one starts fresh rather than tired.',
      severity: 'medium',
    })
  }

  if (named !== 'under-recovered' && sig.readinessLoad !== null && sig.readinessLoad > 1.5) {
    causes.push({
      id: 'overload',
      title: 'Load is piling up faster than usual',
      detail: 'Your last few days carry noticeably more training than your own four-week normal.',
      // Describes load; must never claim to predict injury (CLAUDE.md).
      fix: 'The coach is already letting the next day or two run easier. This compares your load with your own recent normal — a description of the load, not a measure of injury risk.',
      severity: 'medium',
    })
  }

  // Not for athletes still growing: gaining weight then is growth, and a
  // "worth tightening" card about bodyweight is the wrong thing to show a
  // teenager.
  // The same rule the rest of the app uses for "under 18": an unknown age, or
  // a birth year that may still be 18, counts as still growing.
  const stillGrowing = conservative(state.profile, now)
  if (!stillGrowing && sig.weightTrendPerWeek !== null && sig.weightTrendPerWeek > 0.15 && sig.weightKg) {
    const monthly = fmtWeight(sig.weightTrendPerWeek * 4, state.settings.units)
    causes.push({
      id: 'weight',
      title: 'Bodyweight is trending up',
      detail: `Up roughly ${monthly} over the last month. Planche is strength-to-weight, so this shows up directly in your holds.`,
      fix: 'Nothing to panic about — just be aware that holding steady while gaining weight is itself a strength gain. Judge the trend against it.',
      severity: 'low',
    })
  }

  if (sig.warmupRate < 0.7 && state.sessions.length >= 5) {
    causes.push({
      id: 'warmup',
      title: 'Warm-ups are getting skipped',
      detail:
        sig.warmupRate === 0
          ? 'None of your recent sessions included the warm-up.'
          : `Only ${Math.round(sig.warmupRate * 100)}% of recent sessions included the warm-up.`,
      fix: 'The full warm-up costs about three minutes. Warming up tends to help performance on the day — it has not been shown to prevent injury — and it is the moment to notice how your wrists feel before loading them.',
      severity: 'low',
    })
  }

  if (!conservative(state.profile, now) && sig.daysSinceMaxTest !== null && sig.daysSinceMaxTest > 35 && state.sessions.length >= 10) {
    causes.push({
      id: 'testing',
      title: 'You have not tested in a while',
      detail: `Your hold was last measured at its max about ${sig.daysSinceMaxTest} days ago, so your working targets may be based on stale numbers.`,
      fix: 'Run a Max Test on a fresh day. You may already be stronger than the plan assumes.',
      severity: 'low',
    })
  }

  const order = { high: 0, medium: 1, low: 2 }
  causes.sort((a, b) => order[a.severity] - order[b.severity])

  const tighten =
    causes.length === 0 ? '' : ` ${causes.length === 1 ? 'One thing' : `${causes.length} things`} worth tightening below.`
  const summary =
    status === 'stalled' || status === 'regressing'
      ? `${status === 'regressing' ? 'Going backwards' : 'Flat'} for about ${verdict!.weeksFlat} week${
          verdict!.weeksFlat === 1 ? '' : 's'
        }.${tighten}`
      : status === 'noisy'
        ? `${noiseSentence(keyName, swing)}${tighten}`
        : status === 'progressing'
          ? forecast.kind === 'ready'
            ? `You have already held the unlock bar on verified evidence — test it and take the step.${tighten}`
            : `Your verified ${keyName} is moving at about ${(gainPerWeek ?? 0).toFixed(1)}s a week.${
                causes.length === 0 ? ' Nothing here needs tightening.' : tighten
              }`
          : forecast.kind === 'insufficient'
            ? unverified
              ? `Not measurable yet. Progress here is read from verified ${keyName} holds — a filmed set you rate Clean that passes the camera check — and ${
                  verified === 0 ? 'none' : `only ${verified}`
                } of your ${keySessions} sessions with it ${verified === 1 ? 'has' : 'have'} one. ${
                  filmedKeySets.length >= 3
                    ? `You film your sets, so the gap is the check itself${
                        topFlag
                          ? `: the camera most often flags ${FLAG_PHRASE[topFlag[0]] ?? 'a form fault'} (${topFlag[1]} of ${filmedKeySets.length} filmed sets)`
                          : ''
                      }. That is the thing to fix, and the record starts with the first hold that passes.`
                    : 'Film a set from the side next session to start the record.'
                }${tighten}`
              : `${
                  forecast.staleDays !== undefined ? 'Not measured lately' : floorsOnly ? 'Not measured yet' : 'Too early to call'
                } — progress is read from verified ${keyName} holds, and this needs ${forecast.need}${
                  forecast.need.endsWith('.') ? '' : '.'
                }${tighten}`
            : `${
                forecast.kind === 'not-trending' && forecast.ratePerWeek > 0.01
                  ? 'Climbing, but too slowly to put a pace on yet'
                  : 'Flat across your recent verified holds'
              } — a plateau is only called after ${Math.round(PLATEAU_MIN_DAYS / 7)} weeks of them, so this is not one yet.${tighten}`

  return { status, plateau: verdict, gainPerWeek, causes, summary }
}

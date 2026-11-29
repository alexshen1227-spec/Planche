import type { AppState, Block } from '../types'
import { reps } from '../data/blocks'
import { SKILL_PULLUP_PREPARATION } from '../data/skills/frontLever'
import { unassistedDose, type UnassistedWork } from './gym/bodyweightSteps'
import { unfinishedLiftSets } from './gym/progression'
import { cleanOrUnrated, comparableSupportSet, unfinishedSkillExercise } from './progression'
import { addDays, dayKey } from './time'

interface PullSet {
  at: number
  reps: number
  target?: number
  rpe?: number
}

function addPracticeDays(days: Set<string>, sets: PullSet[], minimum: number, since: number, today: string) {
  const visits = new Map<string, PullSet[]>()
  for (const set of sets) {
    if (set.at < since || dayKey(set.at) >= today) continue
    const day = dayKey(set.at)
    const work = visits.get(day) ?? []
    work.push(set)
    visits.set(day, work)
  }
  for (const [day, work] of visits) {
    if (work.length >= 2 && work.every((s) => s.reps >= minimum && (s.rpe ?? 8) <= 8)) days.add(day)
  }
}

export interface PushupEvidence extends UnassistedWork {
  source: 'gym' | 'skill' | 'starter'
  retry?: boolean
}

/** Transfer the latest strict gym result, or prepare another try after zero
 * reps in either player. Successful skill sets use their usual progression. */
export function recentPushups(state: AppState, now: number): PushupEvidence | undefined {
  const from = addDays(now, -42)
  const reportWindow = addDays(now, -84)
  const foundation = state.stepId === 'foundations' && (state.profile.skills ?? ['planche']).includes('planche')
  const prepSince = addDays(now, -28)
  const today = dayKey(now)
  const practice = new Set<string>()
  let after = reportWindow
  let last: PushupEvidence | undefined
  let reported = false
  let practicedHarderPress = false
  function record(sets: PullSet[], source: PushupEvidence['source'], full: boolean) {
    if (!sets.length) return
    const at = Math.max(...sets.map((s) => s.at))
    if (at <= after) return
    after = at
    last = { source, reps: sets.map((s) => s.reps), manageable: full && sets.every((s) => s.reps > 0 && (s.rpe ?? 8) <= 8),
      hard: sets.some((s) => s.reps === 0 || (s.rpe ?? 0) >= 9) }
  }
  for (const a of [state.assessment, ...Object.values(state.tracks ?? {}).map((t) => t.assessment)]) {
    if (a && a.at >= reportWindow && a.at <= now && a.answers.pushups !== undefined) {
      after = Math.max(after, a.at)
      reported = true
    }
  }
  for (const session of state.sessions) {
    if (session.endedAt < reportWindow || session.startedAt > now) continue
    const work = session.sets.filter((s) => s.kind === 'reps' && s.at >= reportWindow && comparableSupportSet(s, now))
    if (work.some((s) => s.at >= from && (s.exerciseId === 'pppu' || s.exerciseId.endsWith('planche-pushup')) &&
      s.value > 0 && cleanOrUnrated(s))) practicedHarderPress = true
    for (const id of ['pushup', 'knee-pushup']) {
      const movement = work.filter((s) => s.exerciseId === id)
      const sets = movement.filter(cleanOrUnrated).map((s) => ({ at: s.at, reps: s.value, rpe: s.rpe ?? session.rpe }))
      const full = sets.length === movement.length && !unfinishedSkillExercise(session, id)
      if (id === 'pushup') record(sets, 'skill', full)
      else if (full && session.workoutName !== 'Quick Log') addPracticeDays(practice, sets, 10, prepSince, today)
    }
  }
  for (const session of state.gym?.sessions ?? []) {
    if (session.endedAt < reportWindow || session.startedAt > now) continue
    for (const row of session.exercises) {
      if (row.exerciseId === 'pseudo-planche-push-up' && row.sets.some((s) => !s.warmup && s.at >= from && s.at <= now && s.reps > 0)) practicedHarderPress = true
      if (!['push-up', 'kneeling-push-up', 'incline-push-up'].includes(row.exerciseId)) continue
      const sets = row.sets.filter((s) => s.at >= reportWindow && s.at <= now && !s.warmup && !s.kg)
      const full = !unfinishedLiftSets(session, row.exerciseId)
      if (row.exerciseId === 'push-up') record(sets, 'gym', full)
      else if (full) addPracticeDays(practice, sets, Math.max(10, row.repRange?.[1] ?? 10), prepSince, today)
    }
  }
  if (last && after < from) {
    last = undefined
    reported = false // Older placement cannot take over from a more recent strict log that has also expired.
  }
  if (last?.reps.some((n) => n > 0)) return last.source === 'gym' || (foundation && Math.max(...last.reps) < 5) ? last : undefined
  if (!last && foundation && !reported && !practicedHarderPress) {
    last = { source: 'starter', reps: [], manageable: false, hard: false }
  }
  if (last && [...practice].filter((day) => day > dayKey(after)).length >= 2) last.retry = true
  return last
}

/** Transfer the repeated strict work to the support slot, inside its set and rep budget. */
export function strictPracticeBlock(block: Block, work: UnassistedWork, source: 'gym' | 'skill'): Block {
  if (block.target.kind !== 'reps') return block
  const next = unassistedDose(work, block.sets, block.target.reps)
  const count = Math.max(1, Math.min(block.target.reps, Math.max(...work.reps), next?.reps ?? Math.min(...work.reps)))
  return { ...block, sets: next?.sets ?? block.sets, target: reps(count),
    note: `Based on your last strict sets${source === 'gym' ? ' in the gym' : ''}. Log the full reps you finish today.` }
}

// These are practice targets for offering one optional full rep. The assisted
// reps never establish a strict rep count or meet a skill standard.
const preparationReps: Record<string, number> = {
  'negative-pullup': 4, 'negative-pull-up': 4, 'partial-pull-up': 4, 'band-assisted-pull-up': 8, 'foot-assisted-ring-pull-up': 8,
}

/** One strict pull-up is a separate movement from a lowering, even on the day both are prescribed. */
export function skillPullupBlocks(state: AppState, block: Block, now: number, allowTrial: boolean, progressed?: number): Block[] {
  if (block.target.kind !== 'reps') return [block]
  const recent = addDays(now, -42)
  const from = addDays(now, -84)
  const prepSince = addDays(now, -28)
  const today = dayKey(now)
  const practice = new Set<string>()
  let last: { at: number; source: 'skill' | 'gym' | 'report'; sets: PullSet[]; complete: boolean } | undefined
  function record(sets: PullSet[], source: 'skill' | 'gym' | 'report', complete: boolean) {
    if (!sets.length) return
    const at = Math.max(...sets.map((s) => s.at))
    if (!last || at > last.at || (at === last.at && last.source === 'report')) last = { at, sets, source, complete }
  }
  const assessments = [state.assessment, ...Object.values(state.tracks ?? {}).map((track) => track.assessment)]
  for (const answer of assessments) if (answer && answer.at >= from && answer.at <= now && answer.answers.pullups !== undefined)
    record([{ at: answer.at, reps: answer.answers.pullups }], 'report', true)
  const report = state.gym?.prefs?.pullupStartingSet
  if (report && report.at >= from && report.at <= now) record([{ at: report.at, reps: report.reps }], 'report', true)
  for (const session of state.sessions) {
    if (session.endedAt < from || session.startedAt > now) continue
    const work = session.sets.filter((s) => s.kind === 'reps' && s.at >= from && comparableSupportSet(s, now))
    for (const id of ['pullup', ...SKILL_PULLUP_PREPARATION]) {
      const movement = work.filter((s) => s.exerciseId === id)
      const full = !unfinishedSkillExercise(session, id)
      const sets = movement.filter(cleanOrUnrated).map((s) => ({ at: s.at, reps: s.value, target: s.target, rpe: s.rpe ?? session.rpe }))
      if (id === 'pullup') record(sets, 'skill', full && sets.length === movement.length)
      else if (full && sets.length === movement.length && session.workoutName !== 'Quick Log') addPracticeDays(practice, sets, preparationReps[id], prepSince, today)
    }
  }
  for (const session of state.gym?.sessions ?? []) {
    if (session.endedAt < from || session.startedAt > now) continue
    for (const row of session.exercises) {
      if (row.exerciseId !== 'pull-up' && !preparationReps[row.exerciseId]) continue
      const sets = row.sets.filter((s) => !s.warmup && !s.kg && s.at >= from && s.at <= now)
      const full = !unfinishedLiftSets(session, row.exerciseId)
      if (row.exerciseId === 'pull-up') record(sets, 'gym', full)
      else if (full) addPracticeDays(practice, sets, preparationReps[row.exerciseId], prepSince, today)
    }
  }

  // A newer log supersedes a starting report even when the log itself is now
  // too old to prescribe from. Reopening an older, higher report would jump the return dose.
  const best = last && (last.source === 'report' || last.at >= recent) ? Math.max(...last.sets.map((s) => s.reps)) : 0
  if (last && best > 0) {
    if (last.source === 'report') {
      const sets = best < 5 ? Math.min(block.sets, best === 1 ? 1 : 2) : block.sets
      const count = Math.min(block.target.reps, Math.max(1, Math.floor(best * 0.7)))
      return [{ ...block, sets, target: reps(count), note: 'Based on your reported starting set. Pull from straight arms and log the full reps you finish.' }]
    }
    const work = {
      reps: last.sets.map((s) => s.reps),
      manageable: last.complete && last.sets.every((s) => s.reps > 0 && s.reps >= (s.target ?? 1) && (s.rpe ?? 8) <= 8),
      hard: last.sets.some((s) => !s.reps || (s.rpe ?? 0) >= 9),
    }
    if (last.source === 'gym') return [strictPracticeBlock(block, work, 'gym')]
    const building = unassistedDose(work, block.sets, block.target.reps)
    const count = building?.reps ?? progressed ?? Math.min(block.target.reps, Math.min(...work.reps))
    return [{ ...block, sets: building?.sets ?? block.sets, target: reps(Math.max(1, count)),
      note: 'Based on your last strict sets. Pull from straight arms and log the full reps you finish.' }]
  }
  const ready = allowTrial && !block.light && [...practice].filter((day) => !last || day > dayKey(last.at)).length >= 2
  const prepSets = Math.min(2, block.sets) - Number(ready)
  const kit = state.profile.equipment
  const easier = kit.includes('rings') ? 'foot-assisted-ring-pull-up' :
    kit.includes('band') && kit.includes('pullup-bar') ? 'band-assisted-pull-up' : kit.includes('box') ? 'negative-pullup' : 'partial-pull-up'
  const practiceNote = easier === 'negative-pullup'
    ? 'Use your stable step to start with your chin over the bar and lower under control. Two sets of four smooth lowerings on two separate days bring one strict rep into a future session.'
    : easier === 'partial-pull-up'
      ? 'From a hang, bend your elbows and pull through the range you can repeat. Build toward two sets of four near eye level on two days before trying a full rep.'
      : 'Choose enough help for smooth reps. After two sets of eight on two separate days, the coach can offer one strict rep.'
  const out: Block[] = []
  if (ready) out.push({ ...block, sets: 1, target: reps(1),
    note: 'Try one smooth pull-up from straight arms. If you trained partials, try this only when they reach near eye level. If the rep stalls, log zero and return to the easier variation.' })
  if (prepSets > 0) out.push({ ...block, exerciseId: easier, sets: prepSets,
    target: reps(preparationReps[easier] === 4 ? 3 : 5), note: practiceNote })
  return out
}

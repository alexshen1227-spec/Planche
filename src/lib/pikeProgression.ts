import type { AppState, Block, SetLog } from '../types'
import { reps } from '../data/blocks'
import { unassistedDose, type UnassistedWork } from './gym/bodyweightSteps'
import { unfinishedLiftSets } from './gym/progression'
import { cleanOrUnrated, comparableSupportSet, unfinishedSkillExercise } from './progression'
import { wholeState } from './skills'
import { addDays, dayKey } from './time'

interface PikeWork extends UnassistedWork {
  source: 'gym' | 'skill'
  recent: boolean
}

type PikeProgress =
  | { preparation: 'trial' | 'practice'; practiceDays: number }
  | { work: PikeWork }

/** Working strength travels between players. The permanent replay standard is read separately. */
export function firstPikeProgress(stateIn: AppState, now: number): PikeProgress | undefined {
  const state = wholeState(stateIn)
  const assessment = state.tracks?.handstand?.assessment
  let latest = assessment?.answers['prep:hspu'] === 1 && assessment.at <= now ? assessment.at : -Infinity
  let work: PikeWork | undefined
  const prep = new Map<string, { sets: number; manageable: boolean }>()
  let lastHardPrep = ''
  const recent = addDays(now, -42)
  const since = dayKey(addDays(now, -28))
  const today = dayKey(now)

  function readFull(sets: { at: number; reps: number; rpe?: number; target?: number }[], complete: boolean, source: PikeWork['source'], lostForm = false) {
    if (!sets.length) return
    const at = Math.max(...sets.map((s) => s.at))
    if (at < latest) return
    if (sets.every((s) => s.reps === 0)) {
      // An isolated zero with no effort or one-rep prescription can be a skipped set.
      if (!lostForm && sets.length === 1 && sets[0].target !== 1 && (sets[0].rpe ?? 0) < 9) return
      work = undefined
    } else {
      work = { source, recent: at >= recent, reps: sets.map((s) => s.reps),
        manageable: complete && sets.every((s) => s.reps >= (s.target ?? 1) && s.reps > 0 && (s.rpe ?? 8) <= 8),
        hard: sets.some((s) => s.reps === 0 || (s.rpe ?? 0) >= 9) }
    }
    latest = at
  }

  for (const session of state.sessions) {
    if (session.startedAt > now || session.workoutName === 'Quick Log') continue
    const full: SetLog[] = []
    const knees = 'kneeling-pike-pushup'
    for (const set of session.sets) {
      if (set.at > now || set.kind !== 'reps' || set.light || set.section === 'warmup' || set.section === 'cooldown') continue
      if (set.exerciseId === 'pike-pushup') full.push(set)
      if (set.exerciseId !== knees) continue
      const day = dayKey(set.at)
      if (day < since) continue
      const comparable = comparableSupportSet(set, now)
      const clean = cleanOrUnrated(set)
      const effort = set.rpe ?? session.rpe ?? 8
      if (comparable && (!clean || effort > 8 || set.value < Math.min(5, set.target)) && day > lastHardPrep) lastHardPrep = day
      if (unfinishedSkillExercise(session, knees)) continue
      const prior = prep.get(day) ?? { sets: 0, manageable: true }
      prior.sets += 1
      prior.manageable &&= comparable && clean && set.value >= 5 && effort <= 8
      prep.set(day, prior)
    }
    const comparable = full.filter((s) => comparableSupportSet(s, now))
    readFull(comparable.map((s) => ({ at: s.at, reps: cleanOrUnrated(s) ? s.value : 0, target: s.target, rpe: s.rpe ?? session.rpe })),
      comparable.length === full.length && !unfinishedSkillExercise(session, 'pike-pushup'), 'skill', comparable.some((s) => !cleanOrUnrated(s)))
  }
  for (const visit of state.gym?.sessions ?? []) {
    if (visit.startedAt > now) continue
    for (const row of visit.exercises) {
      if (row.exerciseId !== 'pike-push-up') continue
      const sets = row.sets.filter((s) => !s.warmup && !s.kg && s.at <= now)
      readFull(sets.map((s) => ({ ...s, target: row.repRange?.[0] })), !unfinishedLiftSets(visit, row.exerciseId), 'gym')
    }
  }
  if (work) return { work }
  if (!Number.isFinite(latest)) return undefined
  const after = dayKey(latest)
  const days = [...prep].filter(([day, p]) => day > after && day > lastHardPrep && p.sets >= 2 && p.manageable)
  return { practiceDays: Math.min(2, days.length), preparation: days.filter(([day]) => day < today).length >= 2 ? 'trial' : 'practice' }
}

export function pikePreparationCue(phase: 'practice' | 'trial', days: number): string {
  if (phase === 'trial') return 'You completed two practice days. On a fresh day, try one full pike rep before your kneeling sets.'
  if (days >= 2) return 'Both practice days are complete. Give your shoulders a break before trying one full pike rep on a fresh day.'
  if (days === 1) return 'One practice day is complete. On another day, aim for two smooth sets of five from your knees with a couple of reps left.'
  return 'Start on your knees and shift your hips back until the reps are smooth. Build to two sets of five with a couple of reps left on two separate days within four weeks.'
}

/** Repeat the reps the athlete could do and earn more sets over time. On an established skill
 * dose, its usual double progression takes over so the press can still reach its replay standard. */
export function pikeWorkingBlock(block: Block, work: PikeWork): Block | undefined {
  if (block.target.kind !== 'reps') return undefined
  const positive = work.reps.filter((n) => n > 0)
  const goal = block.target.reps
  // A planche accessory can gain a set when there is more time. Two completed sets already
  // at its normal rep target keep their double progression when that third set fits.
  const establishedAccessory = block.role !== 'press' && positive.length >= 2 && Math.min(...positive) >= goal
  if (establishedAccessory && work.source === 'skill' && work.recent && work.manageable) return undefined
  const slots = work.recent && work.manageable ? block.sets : Math.min(block.sets, positive.length)
  const next = work.recent ? unassistedDose(work, slots, goal) : {
    sets: Math.min(2, slots), reps: Math.max(1, Math.min(goal, Math.floor(Math.min(...positive) / 2))),
  }
  if (!next && work.source === 'skill' && work.manageable) return undefined
  const dose = next ?? { sets: slots, reps: Math.min(goal, ...positive) }
  const where = work.source === 'gym' ? ' in the gym' : ''
  const cue = work.recent ? `Your last full pike sets${where} guide this dose. Stop while your reps are controlled.`
    : `Your last full pike sets${where} were over six weeks ago. Start here and log what feels repeatable today.`
  return { ...block, sets: dose.sets, target: reps(dose.reps), note: [block.note, cue].filter(Boolean).join(' ') }
}

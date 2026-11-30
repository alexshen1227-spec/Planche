import type { GymExercise } from '../../data/gym/exercises'
import { dayKey } from '../time'
import type { GymDraft } from './draft'
import { focusFromName, type GymFocus } from './focus'
import { performedAt } from './performedVisits'
import type { GymSession } from './types'

export function gymWarmUpMinutes(focus?: GymFocus, override?: number): number {
  return Math.max(0, override ?? (focus === 'athletic' ? 2 : 6))
}

/** The player and its remaining-time estimate consume the same minutes the coach reserved. */
export function gymWarmUp(draft: GymDraft, now: number, previous?: GymSession) {
  const focus = draft.routine?.focus ?? focusFromName(draft.name)
  const minutes = gymWarmUpMinutes(focus, draft.warmUpMin)
  const today = dayKey(now)
  const progress = draft.warmUpProgress && dayKey(draft.warmUpProgress.at) === today ? draft.warmUpProgress.stage : undefined
  const started = draft.items.some((it) => it.sets.some((s) => s.done && dayKey(s.at ?? draft.startedAt) === today)) ||
    previous?.exercises.some((log) => log.sets.some((s) => dayKey(performedAt(previous, s)) === today))
  const rehearsalMin = Math.min(minutes, 3)
  const phase = (started || progress === 'complete' || !minutes) ? 'complete' : progress === 'rehearse' || minutes <= 3 ? 'rehearse' : 'move'
  return { phase, minutes, rehearsalMin, remainingMin: phase === 'complete' ? 0 : phase === 'rehearse' ? rehearsalMin : minutes }
}

/** A rehearsal uses the same equipment as the first available lift and stays comfortably below its working effort. */
export function rehearsalCue(ex: GymExercise): string {
  if (ex.explosive || ex.tier) return 'Walk through the starting position and a few slow practice movements. Save the fast efforts for the planned drill.'
  if (ex.assisted) return 'Set the machine to plenty of assistance. Try 5 smooth reps with your body well supported. Ask for help with the setup if it is new to you.'
  if (ex.id === 'band-assisted-pull-up') return 'Stand with your feet on the ground and rehearse drawing your elbows down 5 times. Check the band and its attachment before the assisted sets.'
  if (ex.needs.some((group) => group.includes('band'))) return 'Start with light band tension. Try 5 slow reps, keeping the return controlled and the band secure.'
  if (ex.load === 'dumbbell' || ex.load === 'kettlebell') return `Rehearse the movement empty-handed, then try 5 easy reps with a light ${ex.load === 'dumbbell' ? 'dumbbell' : 'kettlebell'}. Keep several reps in reserve.`
  if (ex.load === 'barbell') return 'Rehearse the bar path empty-handed. If a light training bar feels comfortable, use it for 5 smooth reps. Ask for help setting up the rack if needed.'
  if (ex.load === 'cable' || ex.load === 'machine') return 'Set up the seat or handle and choose a comfortable light setting. Try 5 smooth reps. If the first setting feels heavy, practise the motion without it.'
  if (ex.pattern === 'vertical-pull') return 'With your feet on the ground, reach up and practise bringing your elbows down toward your ribs 5 times. Keep the full bodyweight pulls for your working sets.'
  if (ex.pattern === 'horizontal-pull' && ex.needs.some((group) => group.includes('rings') || group.includes('smith-machine'))) return 'Keep your feet supported and your body more upright than for the working sets. Try 5 easy rows.'
  if (ex.count === 'seconds') return 'Find the supported starting position and practise a short, comfortable hold. Breathe normally and come out while it still feels easy.'
  return 'Practise the movement slowly through a comfortable range for 5 easy reps. Use a smaller range or more support if needed.'
}

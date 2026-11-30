import type { Session } from '../../types'
import type { GymSession } from '../gym/types'
import { dayKey } from '../time'

export const NEXT_BLOCK_HOURS = 8
export const OVERNIGHT_WINDOW_MS = NEXT_BLOCK_HOURS * 3_600_000

/** A saved workout or its next block can continue that local day or shortly after midnight. */
export function inWorkoutWindow(day: string, at: number | undefined, now: number): boolean {
  if (at === undefined) return day === dayKey(now)
  return typeof at === 'number' && at <= now && (now - at < OVERNIGHT_WINDOW_MS || day === dayKey(now))
}

export type SavedWorkout =
  | { kind: 'gym'; session: GymSession; overnight: boolean }
  | { kind: 'skill'; session: Session; overnight: boolean }

/** A later main workout supersedes an old remainder. Edits to the old log do not renew its offer. */
export function savedWorkout(gym: readonly GymSession[] = [], skills: readonly Session[] = [], now = Date.now()): SavedWorkout | undefined {
  let latest: GymSession | Session | undefined
  for (const sessions of [gym, skills]) {
    for (const session of sessions) {
      if (session.startedAt > now || session.endedAt > now || ('workoutKind' in session && session.workoutKind === 'micro')) continue
      if (!latest || session.endedAt > latest.endedAt ||
          (session.endedAt === latest.endedAt && latest.remaining && !session.remaining)) latest = session
    }
  }
  if (latest?.completion !== 'partial') return undefined
  const day = dayKey(latest.endedAt)
  if (!inWorkoutWindow(day, latest.endedAt, now)) return undefined
  const overnight = day !== dayKey(now)
  if ('workoutKind' in latest) return latest.remaining ? { kind: 'skill', session: latest, overnight } : undefined
  // Today's stopped gym workout can still show its logged sets. Only an actual remainder carries over.
  return latest.remaining || !overnight ? { kind: 'gym', session: latest, overnight } : undefined
}

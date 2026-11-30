import { MUSCLES, MUSCLE_BY_ID, type Muscle } from '../../data/gym/catalog'
import type { GymExercise } from '../../data/gym/exercises'
import { calendarDaysBetween } from '../time'

export interface OverdueMuscle { muscle: Muscle; days: number }
export interface CatchUpContext { due: OverdueMuscle[]; protected: Muscle[] }

/** Rows count toward biceps practice. Holding a bar during a core drill gives the lats very little training. */
export function catchUpMuscles(exercise: Pick<GymExercise, 'compound' | 'primary' | 'secondary'>): Muscle[] {
  return exercise.compound ? [...exercise.primary, ...exercise.secondary] : exercise.primary
}

// A week is the coach's trigger. Only a known gap during otherwise active
// training qualifies. A new athlete or someone returning after a layoff starts normally.
export function catchUpContext(lastHit: Partial<Record<Muscle, number>>, now: number, priorities: readonly Muscle[], upcoming: readonly Muscle[], excluded: readonly Muscle[] = []): CatchUpContext | undefined {
  const hits = (Object.entries(lastHit) as [Muscle, number][]).filter(([, at]) => at <= now)
    .map(([muscle, at]) => ({ muscle, days: calendarDaysBetween(at, now) }))
  if (!hits.some((hit) => hit.days < 7)) return undefined
  const protectedMuscles = new Set([...upcoming, ...hits.filter((hit) => hit.days < 2).map((hit) => hit.muscle)])
  // Flat and incline presses share the pecs, and a long-head extension also works the triceps as a whole.
  for (const { id, sub } of MUSCLES) {
    if (sub && (protectedMuscles.has(id) || protectedMuscles.has(sub))) {
      protectedMuscles.add(id)
      protectedMuscles.add(sub)
    }
  }
  for (const muscle of excluded) protectedMuscles.add(muscle)
  const usual: Muscle[] = ['chest', 'lats', 'quads', 'hamstrings', 'upper-back', 'glutes', 'side-delts', 'triceps', 'biceps', 'calves']
  const priority = (muscle: Muscle) => priorities.includes(muscle) ? priorities.indexOf(muscle) : priorities.length
  const order = (muscle: Muscle) => usual.includes(muscle) ? usual.indexOf(muscle) : usual.length
  const due = hits.filter(({ muscle, days }) => days >= 7 && !protectedMuscles.has(muscle))
    .sort((a, b) => priority(a.muscle) - priority(b.muscle) || b.days - a.days || order(a.muscle) - order(b.muscle))
  return due.length ? { due, protected: [...protectedMuscles] } : undefined
}

export function catchUpLine({ muscle, days }: OverdueMuscle): string {
  return `Catch-up for ${MUSCLE_BY_ID[muscle].label.toLowerCase()}. Your last logged work for this muscle was ${days} days ago.`
}

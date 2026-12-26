import { useMemo } from 'react'
import type { Exercise, PR, Session, TrainingSurface } from '../types'
import { surfaceLabel } from '../data/equipment'
import { isRecordSet } from '../lib/records'
import { isSurfaceAware } from '../lib/skills'
import { fmtHold } from '../lib/time'

/** The two sides are comparable only when the movement and hand support match. */
export function SideRecords({ exercise, sessions, record }: { exercise: Exercise; sessions: readonly Session[]; record?: PR }) {
  const surfaces = useMemo(() => {
    const best = new Map<TrainingSurface | undefined, Partial<Record<'left' | 'right', number>>>()
    for (const session of sessions) {
      if (session.workoutKind === 'micro') continue
      for (const set of session.sets) {
        if (set.exerciseId !== exercise.id || !set.side || !isRecordSet(set)) continue
        const surface = isSurfaceAware(exercise) ? set.surface : undefined
        const sides = best.get(surface) ?? {}
        sides[set.side] = Math.max(sides[set.side] ?? 0, set.value)
        best.set(surface, sides)
      }
    }
    return best
  }, [exercise, sessions])
  if (!surfaces.size && !Object.keys(record?.bySurface ?? {}).length) return null
  const value = (n?: number) => n === undefined ? 'Unrecorded' : exercise.type === 'hold' ? fmtHold(n) : n + ' reps'
  return <div aria-label="Best on each side" role="group" className="mt-2 space-y-1 text-footnote text-ink2 tnum">
    {(['floor', 'parallettes', undefined] as const).map((surface) => {
      const sides = surfaces.get(surface)
      const mark = surface ? record?.bySurface?.[surface] : undefined
      if (!sides && !mark) return null
      const unknown = mark && mark.value > Math.max(sides?.left ?? 0, sides?.right ?? 0)
      return <p key={surface ?? 'unknown'} className="flex flex-wrap gap-x-3">
        {isSurfaceAware(exercise) && <span className="font-medium">{surface ? surfaceLabel(surface) : 'Surface unrecorded'}</span>}
        {sides && <><span>Left · {value(sides.left)}</span><span>Right · {value(sides.right)}</span></>}
        {unknown && <span>Side unrecorded · {value(mark.value)}</span>}
      </p>
    })}
  </div>
}

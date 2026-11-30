import { expect, it } from 'vitest'
import type { GymSession } from './types'
import { liftSeries } from './performance'
import { estimateOneRepMax } from './progression'
import { sessionFromDraft } from './draft'

function session(id: string, day: number, exerciseId: string, sets: { reps: number; kg?: number; warmup?: boolean }[], locationId = 'home'): GymSession {
  return { id, locationId, startedAt: day, endedAt: day + 1, name: 'Training', exercises: [{ exerciseId, sets: sets.map((s) => ({ ...s, at: day })) }] }
}

it('charts the logged bodyweight reps or hold time at the same weight', () => {
  const logs = [
    session('a', 1, 'split-squat', [{ reps: 8 }, { reps: 16, warmup: true }, { reps: 4, kg: 7.5 }]),
    session('b', 2, 'split-squat', [{ reps: 11 }, { reps: 7, kg: 7.5 }]),
    session('c', 3, 'short-copenhagen', [{ reps: 12 }]),
    session('d', 4, 'short-copenhagen', [{ reps: 18 }]),
  ]
  const series = liftSeries(logs)
  const values = (id: string, kg: number) => series.find((s) => s.id === id && s.loadKg === kg)?.points.map((p) => p.value)
  expect(values('split-squat', 0)).toEqual([8, 11])
  expect(values('split-squat', 7.5)).toEqual([4, 7])
  expect(series.find((s) => s.id === 'short-copenhagen')?.kind).toBe('seconds')
  expect(values('short-copenhagen', 0)).toEqual([12, 18])
})

it('compares assistance for a repeatable rep count at the same machine, including zero help', () => {
  const logs = [
    session('a', 1, 'assisted-pull-up', [{ reps: 2, kg: 10 }, { reps: 5, kg: 25 }], 'a'),
    session('b', 2, 'assisted-pull-up', [{ reps: 6, kg: 0 }], 'a'),
    session('unknown help', 3, 'assisted-pull-up', [{ reps: 10 }], 'a'),
    session('c', 3, 'assisted-pull-up', [{ reps: 9, kg: 35 }], 'b'),
  ]
  const [local, away] = liftSeries(logs)
  expect(local).toMatchObject({ kind: 'assistance', placeId: 'a', minReps: 5, points: [{ value: 25 }, { value: 0 }] })
  expect(away.placeId).toBe('b')
  expect(estimateOneRepMax({ reps: 10, kg: 5 }, 'copenhagen-plank')).toBeNull()
})

it('compares empty-sled trips separately from missing or loaded plate settings', () => {
  const logs = [
    session('empty', 1, 'sled-push', [{ reps: 1, kg: 0 }, { reps: 2, kg: 0 }]),
    session('unknown', 2, 'sled-push', [{ reps: 6 }]),
    session('weighted', 3, 'sled-push', [{ reps: 2, kg: 10 }]),
    session('empty again', 4, 'sled-push', [{ reps: 4, kg: 0 }]),
  ]
  expect(liftSeries(logs)).toMatchObject([
    { kind: 'distance', loadKg: 0, points: [{ at: 1, value: 45 }, { at: 4, value: 60 }] },
    { kind: 'distance', loadKg: 10, points: [{ at: 3, value: 30 }] },
  ])
})

it('dates points by when sets were logged and keeps separate workouts on the same date', () => {
  const at = (day: number, hour: number) => new Date(2025, 10, day, hour).getTime()
  const first = at(1, 18), second = at(2, 12), third = at(3, 18), early = at(3, 9)
  const split = sessionFromDraft({
    id: 'open', name: 'Full body', startedAt: first, locationId: 'home',
    items: [{ exerciseId: 'sled-push', plan: { range: [1, 3], targetRpe: 7 }, restSec: 90, unit: 'kg',
      sets: [{ reps: 1, load: 0, at: first + 5000, done: true }, { reps: 2, load: 0, at: third, done: true },
        { reps: 2, load: 0, at: third + 150_000, done: true }, { reps: 3, load: 0, at: third + 270_000, warmup: true, done: true }] }],
  }, third + 300_000)
  const other = session('second', second, 'sled-push', [{ reps: 2, kg: 0 }])
  const sameDate = session('morning', early, 'sled-push', [{ reps: 3, kg: 0 }])
  const [distances] = liftSeries([other, sameDate, split], 'sled-push')
  expect(distances.points).toEqual([{ at: first, value: 15 }, { at: second, value: 30 }, { at: early, value: 45 }, { at: third, value: 60 }])
})

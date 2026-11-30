import { afterEach, expect, it, vi } from 'vitest'
import type { AutoForm, FormCheck, Session } from '../types'
import { initialState, mergeExternalState, normalizeState, reducer } from './store'

const start = new Date(2026, 10, 15, 15).getTime()
const clipKey = 'practice-clip'
const read = (score: number): AutoForm => ({ issues: [], confidence: 0.9, score, cleanSeconds: 8, cleanRatio: 1 })
const session: Session = { id: 'shared', startedAt: start, endedAt: start + 10_000, workoutName: 'Tuck practice',
  workoutKind: 'auto', stepId: 'tuck', sets: [{ exerciseId: 'tuck-planche', kind: 'hold', section: 'main',
    at: start + 5_000, value: 8, target: 8, clipKey }] }
const base = () => ({ ...initialState(), sessions: [structuredClone(session)] })
function update(state: ReturnType<typeof initialState>, form: FormCheck, ms: number, source?: 'athlete' | 'camera') {
  vi.setSystemTime(start + ms)
  return reducer(state, { type: 'UPDATE_SET_FORM', sessionId: session.id, setAt: session.sets[0].at, source, form: { clipKey, ...form } })
}
afterEach(() => vi.useRealTimers())

it.each(['camera later', 'athlete later', 'same millisecond'])('keeps a camera result and the athlete’s own answer in either merge order (%s)', (order) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const original = base()
  const human = update(original, { rating: 'slipped', confirmed: true, issues: ['lean'] }, order === 'athlete later' ? 21_000 : 20_000)
  const camera = update(original, { rating: 'clean', confirmed: false, auto: read(90) }, order === 'camera later' ? 21_000 : 20_000)
  for (const [a, b] of [[human, camera], [camera, human]]) {
    const merged = mergeExternalState(a, b)
    expect(merged.sessions[0].sets[0].form).toEqual({ rating: 'slipped', confirmed: true, issues: ['lean'], clipKey, auto: read(90) })
    const opened = normalizeState(JSON.parse(JSON.stringify(merged)))
    expect(mergeExternalState(opened, camera).sessions[0].sets[0].form).toEqual(merged.sessions[0].sets[0].form)
  }
})

it('keeps both the later human correction and the later reading when each tab still holds the earlier copy of the other', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const older = update(base(), { rating: 'clean', confirmed: true, flightConfirmed: true, auto: read(60) }, 20_000)
  const rated = update(older, { rating: 'broke', confirmed: true, issues: ['arms'], auto: read(60) }, 21_000)
  const rescored = update(older, { ...older.sessions[0].sets[0].form!, auto: read(95) }, 22_000)
  for (const [a, b] of [[rated, rescored], [rescored, rated]]) {
    const merged = mergeExternalState(normalizeState(a), normalizeState(b))
    expect(merged.sessions[0].sets[0].form).toEqual({ rating: 'broke', confirmed: true, issues: ['arms'], clipKey, auto: read(95) })
    expect(mergeExternalState(merged, older).sessions[0].sets[0].form).toEqual(merged.sessions[0].sets[0].form)
  }
})

it('keeps a forgotten band setup forgotten across a stale tab and a backup, then accepts a newly chosen setup', () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(start)
  const key = 'tuck-planche'
  const band = reducer(base(), { type: 'SET_SETUP', exerciseId: key, setup: { assist: 'band', note: 'red' } })
  const forgotten = reducer(band, { type: 'SET_SETUP', exerciseId: key, setup: null })
  const stale = reducer(band, { type: 'SET_SETUP', exerciseId: 'side-plank', setup: { assist: 'feet' } })
  for (const [a, b] of [[forgotten, stale], [stale, forgotten]]) {
    const merged = normalizeState(mergeExternalState(a, b))
    expect(merged.setups?.[key]).toBeUndefined()
    expect(merged.setups?.['side-plank']?.assist).toBe('feet')
    const chosen = reducer(merged, { type: 'SET_SETUP', exerciseId: key, setup: { assist: 'none' } })
    expect(mergeExternalState(forgotten, chosen).setups?.[key]?.assist).toBe('none')
  }
})

it('applies only the part a review callback authored after the live set has changed', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const old = update(base(), { rating: 'clean', confirmed: true, auto: read(60) }, 20_000)
  const corrected = update(old, { rating: 'slipped', confirmed: true }, 21_000, 'athlete')
  const rescored = update(corrected, { ...old.sessions[0].sets[0].form!, auto: read(90) }, 22_000, 'camera')
  expect(rescored.sessions[0].sets[0].form).toMatchObject({ rating: 'slipped', auto: read(90) })
  const rerated = update(rescored, { rating: 'broke', confirmed: true, auto: read(60) }, 23_000, 'athlete')
  expect(rerated.sessions[0].sets[0].form).toMatchObject({ rating: 'broke', auto: read(90) })
  const different = update(rerated, { clipKey: 'different-recording', rating: 'clean', auto: read(100) }, 24_000, 'camera')
  expect(different).toBe(rerated)
})

import { describe, expect, it } from 'vitest'
import type { Session, SetLog } from '../types'
import { milestoneClips, planMilestonePins, progressClips } from './highlights'
import { clipAlignment, comparisonWindow } from './clipAlignment'
import { ALL_STEPS } from '../data/progressions'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 1, 12)

function tuck(value: number, daysAgo: number, clipKey: string | undefined, verified: boolean): SetLog {
  return {
    exerciseId: 'tuck-planche',
    kind: 'hold',
    value,
    target: value,
    section: 'main',
    surface: 'parallettes',
    at: NOW - daysAgo * DAY,
    ...(clipKey ? { clipKey } : {}),
    ...(verified
      ? {
          form: {
            rating: 'clean' as const,
            confirmed: true,
            flightConfirmed: true,
            auto: { issues: [], heldIssues: [], confidence: 0.9, cleanSeconds: value, cleanRatio: 1 },
          },
        }
      : {}),
  }
}

const session = (sets: SetLog[]): Session => ({
  id: `s${sets[0].at}`,
  startedAt: sets[0].at,
  endedAt: sets[0].at + 1_800_000,
  workoutName: 'Training Day',
  workoutKind: 'auto',
  stepId: 'tuck',
  sets,
})

describe('milestone clips', () => {
  it('keeps where you started and your best verified hold, per step', () => {
    const read = (set: SetLog): SetLog => ({ ...set, form: { rating: 'slipped', auto: { issues: ['lean'], confidence: 0.8, cleanSeconds: 1, cleanRatio: 0.3 } } })
    const sessions = [
      // Filmed, but the camera could not read it: nothing to watch.
      session([tuck(3, 70, 'refused', false)]),
      session([tuck(3, 60, undefined, false), read(tuck(4, 60, 'first', false))]),
      session([tuck(9, 30, 'nine', true)]),
      // Longest on the stopwatch, but unverified: not the best verified hold.
      session([tuck(15, 10, 'fifteen-unverified', false), tuck(12, 10, 'twelve', true)]),
    ]
    expect(milestoneClips({ sessions })).toEqual([
      { stepId: 'tuck', kind: 'first', clipKey: 'first', value: 4, at: NOW - 60 * DAY },
      { stepId: 'tuck', kind: 'best', clipKey: 'twelve', value: 12, at: NOW - 10 * DAY },
    ])
  })

  it('falls back to the first filmed hold when the camera read none of them', () => {
    const sessions = [session([tuck(3, 20, 'a', false)]), session([tuck(5, 10, 'b', false)])]
    expect(milestoneClips({ sessions })).toEqual([{ stepId: 'tuck', kind: 'first', clipKey: 'a', value: 3, at: NOW - 20 * DAY }])
  })

  it('names one clip once when the first filmed hold is also the best', () => {
    const sessions = [session([tuck(8, 5, 'only', true)])]
    expect(milestoneClips({ sessions })).toEqual([{ stepId: 'tuck', kind: 'first', clipKey: 'only', value: 8, at: NOW - 5 * DAY }])
  })

  it('keeps a hand-reviewed or frame-timed first recording when a later camera reading arrives', () => {
    const first = tuck(3, 2, 'first', false)
    const later = tuck(8, 1, 'later', true)
    const stored = [first, later].map((set) => ({ key: set.clipKey!, at: set.at, exerciseId: set.exerciseId, seconds: set.value, bytes: 20 }))
    const marked: SetLog = { ...first, timing: { method: 'video', videoStartSec: 1, videoEndSec: 4 } }
    for (const baseline of [marked, { ...first, form: { rating: 'slipped' as const, confirmed: true } }]) {
      const sessions = [session([baseline]), session([later])]
      const chosen = progressClips({ sessions }, stored)
      expect(chosen.find((c) => c.key === 'first')?.reason).toBe('first hold')
      expect(chosen.find((c) => c.key === 'later')?.reason).toBe('best verified hold')
      const manuallyUnpinned = stored.map((c) => c.key === 'first' ? { ...c, pinned: false, pinSource: 'manual' as const } : c)
      const afterChoice = progressClips({ sessions }, manuallyUnpinned)
      expect(afterChoice.find((c) => c.key === 'first')).toMatchObject({ reason: 'first hold', pinned: false, pinSource: 'manual' })
      expect(afterChoice.find((c) => c.key === 'first')?.autoPin).toBeUndefined()
      expect(afterChoice.find((c) => c.key === 'later')).toMatchObject({ reason: 'best verified hold', autoPin: true })
    }
  })
})

describe('keeping milestone clips pinned', () => {
  const clip = (key: string, pinned = false) => ({ key, pinned })

  it('pins milestones that are not pinned yet, and remembers them as its own', () => {
    expect(planMilestonePins(['a', 'b'], [], [clip('a'), clip('b')])).toEqual({ pin: ['a', 'b'], unpin: [], ours: ['a', 'b'] })
  })

  it('unpins its own pin once a better hold replaces it, so it ages out normally', () => {
    expect(planMilestonePins(['first', 'new-best'], ['first', 'old-best'], [clip('first', true), clip('old-best', true), clip('new-best')])).toEqual({
      pin: ['new-best'],
      unpin: ['old-best'],
      ours: ['new-best', 'first'],
    })
  })

  it('never touches a pin the athlete set', () => {
    // Pinned by hand: wanted or not, it is not this code's to remove.
    const plan = planMilestonePins(['milestone'], [], [clip('milestone', true), clip('favourite', true)])
    expect(plan.unpin).toEqual([])
    expect(plan.ours).toEqual([])
  })

  it('leaves alone a milestone the athlete unpinned by hand', () => {
    const plan = planMilestonePins(['first'], ['first'], [clip('first', false)], ['first'])
    expect(plan.pin).toEqual([])
    expect(plan.ours).toEqual([])
    expect(planMilestonePins([], ['first'], [clip('first', true)], ['first']).unpin).toEqual([])
  })

  it('skips milestones whose footage is already gone', () => {
    expect(planMilestonePins(['deleted'], ['deleted'], [])).toEqual({ pin: [], unpin: [], ours: [] })
  })
})

describe('the local progress library', () => {
  const meta = (s: SetLog) => ({ key: s.clipKey ?? s.form!.clipKey!, at: s.at, exerciseId: s.exerciseId, seconds: s.kind === 'hold' ? s.value : 0,
    ...(s.kind === 'reps' ? { reps: s.value } : {}), bytes: 20 })
  it('retains an assisted start, the first free flight the athlete confirms, and the later verified best after a new record', () => {
    const assisted = { ...tuck(20, 65, 'with-band', true), assist: 'band' as const }
    const unknown = tuck(8, 60, 'timer', false)
    const unconfirmed = { ...tuck(8, 59, 'camera', true), form: { ...tuck(8, 59, 'camera', true).form!, confirmed: false } }
    const first = tuck(2, 57, 'first-free', true)
    const improved = tuck(9, 2, 'best', true)
    const clips = [assisted, unknown, unconfirmed, first, improved]
    const sessions = clips.map((c) => session([c]))
    const library = clips.map(meta)
    expect(progressClips({ sessions }, library).map((c) => [c.key, c.reason])).toEqual([
      ['best', 'best verified hold'], ['first-free', 'first free hold'], ['camera', undefined], ['timer', undefined], ['with-band', 'first hold'],
    ])
    const needed = progressClips({ sessions }, library, ['first-free']).filter((c) => c.autoPin).map((c) => c.key)
    expect(needed).not.toContain('first-free')
    expect(needed).toContain('best')
    const repeated = milestoneClips({ sessions: sessions.slice(0, -1) })
    expect(repeated.map((c) => c.clipKey)).toEqual(['with-band', 'first-free'])
    expect(milestoneClips({ sessions: [
      { ...session([first]), workoutName: 'Quick Log' }, { ...session([first]), workoutKind: 'micro' },
      session([{ ...first, repaired: ['form'] }]), session([assisted]),
    ] }).map((c) => c.clipKey)).toEqual(['with-band'])
  })
  it('covers every calisthenics road, uses surviving footage and accepts older form-only clip links', () => {
    for (const skill of ['handstand', 'frontlever', 'planche', 'flag', 'ninety']) {
      const step = ALL_STEPS.find((s) => s.skill === skill)!
      const sets = ['gone', 'unpin', 'exists'].map((key, i) => ({ ...tuck(3, 20 - i, undefined, false), exerciseId: step.keyExerciseId,
        form: { rating: 'slipped' as const, clipKey: key } }))
      const library = progressClips({ sessions: [session(sets)] }, sets.slice(1).map(meta), ['unpin'])
      expect(library.find((c) => c.reason === 'first hold')).toMatchObject({ key: 'unpin', skill })
      expect(library.find((c) => c.key === 'unpin')?.autoPin).toBeUndefined()
      expect(library.find((c) => c.key === 'exists')).toMatchObject({ reason: 'latest', autoPin: true })
    }
  })
  it('keeps a prescribed band straddle as the starting clip and credits only the free exercise on the straddle path', () => {
    const band: SetLog = { ...tuck(30, 70, 'prescribed-band', true), exerciseId: 'band-straddle-planche', section: 'strength' }
    const first = { ...tuck(2, 60, 'first-free', true), exerciseId: 'straddle-planche' }
    const best = { ...tuck(6, 10, 'best-free', true), exerciseId: 'straddle-planche' }
    const sets = [band, first, best]
    const sessions = sets.map((set) => session([set]))
    const chosen = progressClips({ sessions }, sets.map(meta))
    expect(chosen.map((c) => [c.key, c.reason, c.credited])).toEqual([
      ['best-free', 'best verified hold', 6], ['first-free', 'first free hold', undefined], ['prescribed-band', 'first hold', undefined],
    ])
    const marks = milestoneClips({ sessions })
    expect(marks.map((m) => m.stepId)).toEqual(['straddle', 'straddle', 'straddle'])
    // An earlier camera reading with no confirmed flight can precede the band practice.
    const earlier: SetLog = { ...first, at: band.at - DAY, clipKey: 'early', form: { rating: 'slipped', confirmed: true } }
    expect(milestoneClips({ sessions: [session([earlier]), ...sessions] }).map((m) => m.clipKey)).toEqual(['early', 'first-free', 'best-free'])
    // Later band work cannot turn an already established free hold into a new first.
    expect(milestoneClips({ sessions: [session([first]), session([{ ...band, at: first.at + DAY }]), session([best])] })
      .map((m) => m.kind)).toEqual(['first', 'best'])
  })
  it('keeps the dated left and right practice labels stable when an athlete pins or unpins the earlier clip', () => {
    const left: SetLog = { ...tuck(3, 1, 'left', false), exerciseId: 'one-leg-planche', side: 'left' }
    const right: SetLog = { ...left, at: left.at + 120_000, side: 'right', clipKey: 'right' }
    const state = { sessions: [session([left, right])] }
    for (const pinned of [true, false]) {
      const library = progressClips(state, [{ ...meta(left), pinSource: 'manual', pinned }, meta(right)])
      expect(library.map((c) => [c.key, c.reason, Boolean(c.autoPin)])).toEqual([
        ['right', 'latest', true], ['left', 'first hold', false],
      ])
    }
    expect(progressClips(state, [meta(right)])[0]).toMatchObject({ key: 'right', reason: 'first hold', autoPin: true })
  })
  it('shows one recording on its actual movement when an imported set reuses its clip key', () => {
    const filmed = tuck(5, 4, 'same-file', false)
    const unrelated = { ...tuck(12, 2, 'same-file', true), exerciseId: 'wall-handstand' }
    const sessions = [session([filmed]), session([unrelated])]
    const stored = meta(filmed)
    expect(milestoneClips({ sessions }, new Map([[stored.key, stored]]))).toEqual([
      { stepId: 'tuck', kind: 'first', clipKey: stored.key, value: 5, at: filmed.at },
    ])
    expect(progressClips({ sessions }, [stored])[0]).toMatchObject({ set: filmed, reason: 'first hold' })
  })
  it('keeps first, reviewed best, latest and no more than three intervening references per skill', () => {
    const sets = Array.from({ length: 28 }, (_, i): SetLog => ({
      ...tuck(i === 18 ? 12 : i + 1, (27 - i) * 7, String(i), false), exerciseId: 'wall-hspu', kind: 'reps', section: 'strength',
      ...(i === 18 ? { form: { rating: 'clean', confirmed: true, visualReviewPassed: true } } : {}),
    }))
    const orphan = { ...meta(sets[0]), key: 'manual', pinned: true }
    const result = progressClips({ sessions: [session(sets)] }, [...sets.map(meta), orphan])
    expect(result.find((c) => c.key === '0')?.reason).toBe('first rep set')
    expect(result.find((c) => c.key === '18')).toMatchObject({ reason: 'best reviewed reps', credited: 12 })
    expect(result.find((c) => c.key === '27')?.reason).toBe('latest')
    expect(result.filter((c) => c.reason === 'timeline')).toHaveLength(3)
    expect(result.find((c) => c.key === 'manual')).toMatchObject({ pinned: true, set: undefined })
    expect(result.filter((c) => c.reason)).toHaveLength(6)
  })
  it('aligns the shared hold interval using both frame marks and actual camera latency', () => {
    const marked = { ...tuck(5, 1, 'marked', false), timing: { method: 'video' as const, videoStartSec: 3, videoEndSec: 8 } }
    const late = { ...tuck(9, 3, 'late', false), leadInSec: 8, recordingOffsetSec: 2 }
    const l = clipAlignment({ key: 'marked', set: marked }, 12)
    const r = clipAlignment({ key: 'late', set: late }, 8)
    expect(comparisonWindow(l, r)).toEqual({ from: 2, to: 5 })
    expect(l.origin + 2).toBe(5)
    expect(r.origin + 2).toBe(0)
    expect(clipAlignment({ key: 'reps', reps: 8 }, 7)).toEqual({ origin: 0, end: 7, label: 'Start of rep recording' })
    expect(clipAlignment({ key: 'old' }, 7).label).toBe('Recording start')
  })
})

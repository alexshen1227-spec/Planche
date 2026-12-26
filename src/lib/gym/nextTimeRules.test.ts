import { describe, expect, it } from 'vitest'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { buildGymSession } from './builder'
import { draftItemFromPlan, sessionFromDraft, type DraftItem } from './draft'
import { draftItemFor, replacementItem } from './draftItem'
import { heavierEquivalent, outgrownReplacement, readSetPattern, suggestLoad, TECHNIQUE_LABEL, TOP_WEIGHT_EXTRA_REPS } from './progression'
import { nextTimeLines } from './sessionLines'
import type { GymExerciseLog, GymLocation, GymSession, GymSet, Technique } from './types'
import { toKg } from './units'

// "Next time" rules (2026-12): a lighter weight is read from the whole set pattern, never one set, and a lift at the
// heaviest weight a place has keeps progressing (another movement here, or reps, tempo and pauses in place).
const T0 = Date.UTC(2026, 10, 2, 17)
const DAY = 86_400_000
const lb = (n: number) => toKg(n, 'lb')

const place = (equipment: GymLocation['equipment'], id = 'p'): GymLocation => ({
  id, name: 'Gym', unit: 'lb', equipment, gear: { dumbbells: { stepKg: lb(5), maxKg: lb(50) } }, updatedAt: T0 - DAY,
})
const dumbbellsOnly = place(['dumbbells', 'bench'])
const fullGym = place(['dumbbells', 'bench', 'barbell', 'squat-rack', 'chest-press-machine', 'cable', 'smith-machine'])

const set = (pounds: number, reps: number, rpe?: number, at = T0): GymSet =>
  ({ kg: lb(pounds), unit: 'lb', reps, at, ...(rpe !== undefined ? { rpe } : {}) })
const visit = (id: string, at: number, exerciseId: string, sets: GymSet[], extra: Partial<GymExerciseLog> = {}, locationId = 'p'): GymSession => ({
  id, locationId, startedAt: at, endedAt: at + 3_600_000, name: 'Upper body', completion: 'full',
  exercises: [{ exerciseId, sets: sets.map((s) => ({ ...s, at })), plannedWorkingSets: sets.length, ...extra }],
})
const ask = (exerciseId: string, sessions: GymSession[], range: [number, number], o: { location?: GymLocation; youth?: boolean; now?: number } = {}) =>
  suggestLoad({ exerciseId, location: o.location ?? dumbbellsOnly, sessions, plan: { range, targetRpe: 8 }, youth: o.youth, now: o.now ?? T0 + 2 * DAY })

describe('bug 1: one outlier set never lowers the load', () => {
  const raise = 'bent-arm-db-lateral-raise'
  it('6 then 14 at 10 lb holds 10 lb, and says why', () => {
    for (const order of [[6, 14], [14, 6]]) {
      const s = ask(raise, [visit('a', T0, raise, order.map((n) => set(10, n)))], [10, 15])
      expect(s.kind).toBe('repeat')
      expect(s.kg).toBeCloseTo(lb(10), 6)
      expect(s.why).toContain('One low set (6) beside 14 reps does not lower the load: a fluke, or a warm-up?')
      expect(s.why).not.toMatch(/fell short|lighter/)
    }
  })
  it('the finish screen says the same', () => {
    const done = visit('a', T0, raise, [set(10, 6), set(10, 14)], { repRange: [10, 15], targetRpe: 8 })
    const [line] = nextTimeLines(done, [done], dumbbellsOnly, false)
    expect(line.text).toBe('Next time: 10 lb × 10–15')
    expect(line.why).toContain('fluke, or a warm-up?')
  })
  it('a set that reached the range keeps the load even beside a very hard miss or a zero', () => {
    for (const sets of [[set(10, 6, 10), set(10, 14, 8)], [set(10, 12), set(10, 0)], [set(10, 3, 9), set(10, 10), set(10, 11)]]) {
      const s = ask(raise, [visit('a', T0, raise, sets)], [10, 15])
      expect(s.kind).toBe('repeat')
      expect(s.kg).toBeCloseTo(lb(10), 6)
    }
  })
  it('reads the pattern, not one set: the stray set is left out of the middle', () => {
    expect(readSetPattern([{ reps: 6 }, { reps: 14 }], 10)).toMatchObject({ reached: true, stray: 6, typical: 14, failed: false })
    expect(readSetPattern([{ reps: 9 }, { reps: 11 }], 10)).toMatchObject({ reached: true, typical: 9 })
    expect(readSetPattern([{ reps: 9 }, { reps: 11 }], 10).stray).toBeUndefined()
    // Two low sets are not one stray set.
    expect(readSetPattern([{ reps: 4 }, { reps: 5 }, { reps: 12 }], 10).stray).toBeUndefined()
  })
})

describe('bug 1: consistent misses lower the load', () => {
  const press = 'db-bench-press'
  it('every set short with a very hard effort logged: one step lighter', () => {
    const s = ask(press, [visit('a', T0, press, [set(40, 5, 9), set(40, 4, 9), set(40, 4, 10)])], [6, 10])
    expect(s).toMatchObject({ kind: 'decrease' })
    expect(s.kg).toBeCloseTo(lb(35), 6)
    expect(s.why).toBe('No set reached 6 reps, and a set was logged as very hard (effort 10): one step lighter, then build back.')
  })
  it('every set short in two sessions running at the same load: one step lighter, with no effort logged', () => {
    const first = visit('a', T0, press, [set(40, 4), set(40, 4), set(40, 3)])
    const second = visit('b', T0 + 3 * DAY, press, [set(40, 5), set(40, 4), set(40, 4)])
    const s = ask(press, [first, second], [6, 10], { now: T0 + 5 * DAY })
    expect(s.kind).toBe('decrease')
    expect(s.kg).toBeCloseTo(lb(35), 6)
    expect(s.why).toContain('in two sessions running at this load')
  })
  it('compares the prior visit with the resumed sets, even when the workout was opened earlier', () => {
    const long = visit('resumed', T0, press, [set(40, 9), set(40, 9)])
    long.endedAt = T0 + 4 * DAY
    long.exercises[0].sets.push(set(40, 5, undefined, long.endedAt), set(40, 4, undefined, long.endedAt))
    const between = visit('between', T0 + 2 * DAY, press, [set(40, 5), set(40, 4)])
    const next = () => ask(press, [long, between], [6, 10], { now: T0 + 5 * DAY })
    expect(next()).toMatchObject({ kind: 'decrease', basedOnAt: long.endedAt })
    between.exercises[0].sets[1].reps = 8
    expect(next()).toMatchObject({ kind: 'repeat', basedOnAt: long.endedAt })
  })
  it('a set that ended with no reps among short sets is a failure', () => {
    const s = ask(press, [visit('a', T0, press, [set(40, 4), set(40, 0)])], [6, 10])
    expect(s.kind).toBe('decrease')
    expect(s.why).toContain('a set ended with none')
  })
})

describe('bug 1: missing effort is never evidence for a lighter load', () => {
  const press = 'db-bench-press'
  it('every set short once, no effort logged: the weight holds, and the next step is named', () => {
    const s = ask(press, [visit('a', T0, press, [set(40, 4), set(40, 4), set(40, 3)])], [6, 10])
    expect(s.kind).toBe('repeat')
    expect(s.kg).toBeCloseTo(lb(40), 6)
    expect(s.why).toContain('Every set fell short of 6 reps, but no effort was logged, so the weight holds.')
    expect(s.why).toContain('A second short session in a row, or a set logged at effort 9 or more, means one step lighter.')
  })
  it('logged efforts under very hard hold too', () => {
    const s = ask(press, [visit('a', T0, press, [set(40, 5, 8), set(40, 4, 8.5)])], [6, 10])
    expect(s.kind).toBe('repeat')
    expect(s.why).toContain('none was logged as very hard')
  })
  it('a missing effort is not read as a very hard one', () => {
    expect(readSetPattern([{ reps: 3 }, { reps: 2 }], 6).failed).toBe(false)
    expect(readSetPattern([{ reps: 3, rpe: 9 }, { reps: 2 }], 6).failed).toBe(true)
  })
  it('the session before only counts when most of its sets fell short at the same load', () => {
    const fine = visit('a', T0, press, [set(40, 8), set(40, 7), set(40, 4)])
    const lighter = visit('a', T0, press, [set(35, 4), set(35, 4)])
    for (const before of [fine, lighter]) {
      const now = visit('b', T0 + 3 * DAY, press, [set(40, 4), set(40, 4), set(40, 3)])
      expect(ask(press, [before, now], [6, 10], { now: T0 + 5 * DAY }).kind).toBe('repeat')
    }
  })
})

describe('bug 2: capped at the heaviest weight, with an alternative here', () => {
  const press = 'db-bench-press'
  const top = [visit('a', T0, press, [set(50, 12), set(50, 12), set(50, 12)], { repRange: [8, 12], targetRpe: 8 })]
  it('switches to a barbell bench press, started no heavier than both dumbbells together', () => {
    const s = ask(press, top, [8, 12], { location: fullGym })
    expect(s).toMatchObject({ kind: 'at-top-weight', progressBy: 'switch', alternative: { exerciseId: 'bench-press' } })
    expect(s.alternative!.kg!).toBeGreaterThan(lb(80))
    expect(s.alternative!.kg!).toBeLessThanOrEqual(lb(100) + 1e-9)
    expect(s.why).toMatch(/^This is the heaviest weight here and every set reached 12: switch to Barbell bench press from \d+ lb, which can keep getting heavier\. Staying with Dumbbell bench press\? Then aim for 13 reps per set\.$/)
    // Staying put still progresses: the in-place target travels with the switch.
    expect(s.targetReps).toBe(13)
    expect(s.kg).toBeCloseTo(lb(50), 6)
  })
  it('the finish screen names the switch and its start', () => {
    const [line] = nextTimeLines(top[0], top, fullGym, false)
    expect(line.text).toMatch(/^Next time: switch to Barbell bench press · \d+ lb × 8–12$/)
  })
  it('only equipment listed at this place is ever suggested', () => {
    const smithOnly = place(['dumbbells', 'bench', 'smith-machine'])
    const s = ask(press, top, [8, 12], { location: smithOnly })
    expect(s.alternative?.exerciseId).toBe('smith-bench-press')
    // A machine's first load is never guessed.
    expect(s.alternative?.kg).toBeUndefined()
    for (const location of [dumbbellsOnly, smithOnly, fullGym, place(['dumbbells', 'bench', 'cable'])]) {
      const alt = heavierEquivalent(GYM_EXERCISE_BY_ID[press], location, lb(50))
      if (!alt) continue
      const have = new Set<string>(['floor', ...location.equipment])
      expect(alt.needs.every((group) => group.some((item) => have.has(item)))).toBe(true)
    }
  })
  it('under 18, a lift that needs coaching is not the switch: a machine is, with no guessed weight', () => {
    const s = ask(press, top, [8, 12], { location: fullGym, youth: true })
    expect(s.progressBy).toBe('switch')
    expect(GYM_EXERCISE_BY_ID[s.alternative!.exerciseId].technical).toBeFalsy()
    expect(s.alternative!.kg).toBeUndefined()
  })
  it('never starts the bar heavier than both dumbbells carried, even when the empty bar is', () => {
    const light = [visit('l', T0, press, [set(20, 12), set(20, 12)], { repRange: [8, 12], targetRpe: 8 })]
    const heavyBar = { ...fullGym, gear: { dumbbells: { stepKg: lb(5), maxKg: lb(20) }, barbell: { minKg: lb(45), stepKg: lb(5) } } }
    const s = ask(press, light, [8, 12], { location: heavyBar })
    expect(s.alternative?.exerciseId).toBe('bench-press')
    expect(s.alternative?.kg).toBeUndefined()
    const roomy = { ...heavyBar, gear: { ...heavyBar.gear, barbell: { minKg: lb(35), stepKg: lb(5) } } }
    expect(ask(press, light, [8, 12], { location: roomy }).alternative?.kg).toBeCloseTo(lb(35), 6)
  })
  it('a one-arm row goes to a row on other kit here', () => {
    const row = 'db-row'
    const s = ask(row, [visit('r', T0, row, [set(50, 12), set(50, 12)])], [8, 12], { location: place(['dumbbells', 'bench', 'cable-row', 'row-machine', 'cable']) })
    expect(s.progressBy).toBe('switch')
    expect(GYM_EXERCISE_BY_ID[s.alternative!.exerciseId].pattern).toBe('horizontal-pull')
    expect(['cable', 'cable-row', 'row-machine']).toContain(GYM_EXERCISE_BY_ID[s.alternative!.exerciseId].stepFrom)
  })
  it('the builder plans the alternative in place of the lift, linked to it, with the linked start', () => {
    const plan = buildGymSession({ focus: 'push', minutes: 45, location: fullGym, sessions: top, ratings: { [press]: 'like' }, now: T0 + 2 * DAY })
    const item = plan.items.find((it) => it.inPlaceOf === press)
    expect(item?.exerciseId).toBe('bench-press')
    expect(plan.items.some((it) => it.exerciseId === press)).toBe(false)
    expect(item!.suggestion.kind).toBe('from-estimate')
    expect(item!.suggestion.kg!).toBeLessThanOrEqual(lb(100) + 1e-9)
    expect(plan.notes?.join(' ')).toContain('Dumbbell bench press has reached the heaviest weight here')
    const draft = draftItemFromPlan(item!, fullGym, top)
    expect(draft).toMatchObject({ exerciseId: 'bench-press', swappedFrom: press, swapReason: 'outgrown' })
  })
  it('a favourite stays planned, and still offers the switch', () => {
    const plan = buildGymSession({ focus: 'push', minutes: 45, location: fullGym, sessions: top, ratings: { [press]: 'love' }, now: T0 + 2 * DAY })
    const item = plan.items.find((it) => it.exerciseId === press)
    expect(item?.suggestion.alternative?.exerciseId).toBe('bench-press')
  })
  it('keeps the history linked through the switch, and the athlete can go back', () => {
    const old = draftItemFor(GYM_EXERCISE_BY_ID[press], fullGym, top, false, 3, T0 + 2 * DAY)
    const switched = replacementItem(old, GYM_EXERCISE_BY_ID['bench-press'], fullGym, top, false, 3, T0 + 2 * DAY, undefined, undefined, 'outgrown')
    expect(switched).toMatchObject({ exerciseId: 'bench-press', swappedFrom: press, swapReason: 'outgrown' })
    expect(switched.suggestion?.kind).toBe('from-estimate')
    expect(switched.suggestion?.why).toContain('in place of Dumbbell bench press')
    // Once done, the switch stands at this place until the athlete goes back.
    const benched = visit('b', T0 + 2 * DAY, 'bench-press', [set(95, 10, 8), set(95, 10, 8)], { swappedFrom: press, swapReason: 'outgrown' })
    expect(outgrownReplacement([...top, benched], press, T0 + 4 * DAY, fullGym.id)).toBe('bench-press')
    expect(outgrownReplacement([...top, benched], press, T0 + 4 * DAY, 'elsewhere')).toBeUndefined()
    const replanned = buildGymSession({ focus: 'push', minutes: 45, location: fullGym, sessions: [...top, benched], ratings: { [press]: 'like' }, now: T0 + 4 * DAY })
    expect(replanned.items.find((it) => it.exerciseId === 'bench-press')?.inPlaceOf).toBe(press)
    // Going back: the original again, recorded as kept over the alternative, which then progresses in place.
    const back = replacementItem(switched, GYM_EXERCISE_BY_ID[press], fullGym, top, false, 3, T0 + 2 * DAY)
    expect(back).toMatchObject({ exerciseId: press, swappedFrom: 'bench-press' })
    expect(back.swapReason).toBeUndefined()
    expect(back.suggestion?.alternative).toBeUndefined()
    const kept = sessionFromDraft({ id: 'k', startedAt: T0 + 2 * DAY, locationId: fullGym.id, name: 'Push',
      items: [{ ...back, sets: back.sets.map((s) => ({ ...s, done: true, reps: 12 })) } satisfies DraftItem] }, T0 + 2 * DAY + 3_600_000)
    expect(kept.exercises[0]).toMatchObject({ exerciseId: press, swappedFrom: 'bench-press' })
    const after = ask(press, [...top, kept], [8, 12], { location: fullGym, now: T0 + 4 * DAY })
    expect(after.progressBy).toBe('reps')
    expect(after.why).toContain('You kept Dumbbell bench press over Barbell bench press, so it progresses here.')
    expect(after.alternative?.exerciseId).toBe('bench-press')
  })
})

describe('bug 2: capped at the heaviest weight, no alternative here', () => {
  const press = 'db-bench-press'
  const at = (reps: number, technique?: Technique, rpe?: number) =>
    [visit('a', T0, press, [set(50, reps, rpe), set(50, reps, rpe), set(50, reps, rpe)], { repRange: [8, 12], targetRpe: 8, ...(technique ? { technique } : {}) })]
  it('adds a rep per set, at the same weight', () => {
    const s = ask(press, at(12), [8, 12])
    expect(s).toMatchObject({ kind: 'at-top-weight', progressBy: 'reps', targetReps: 13 })
    expect(s.alternative).toBeUndefined()
    expect(s.kg).toBeCloseTo(lb(50), 6)
    expect(s.why).toBe('This is the heaviest weight here and every set reached 12: next, aim for 13 reps per set.')
    const [line] = nextTimeLines(at(12)[0], at(12), dumbbellsOnly, false)
    expect(line.text).toBe('Next time: 50 lb × 13')
  })
  it('past the extended range, slows the lowering; then adds a pause', () => {
    const ceiling = 12 + TOP_WEIGHT_EXTRA_REPS
    expect(ask(press, at(ceiling), [8, 12])).toMatchObject({ progressBy: 'tempo', technique: 'tempo', targetReps: 12 })
    const [line] = nextTimeLines(at(ceiling)[0], at(ceiling), dumbbellsOnly, false)
    expect(line.text).toBe(`Next time: 50 lb × 12 · ${TECHNIQUE_LABEL.tempo}`)
    expect(ask(press, at(12, 'tempo'), [8, 12])).toMatchObject({ progressBy: 'tempo', technique: 'tempo', targetReps: 13 })
    expect(ask(press, at(ceiling, 'tempo'), [8, 12])).toMatchObject({ progressBy: 'pause', technique: 'pause', targetReps: 12 })
    const end = ask(press, at(ceiling, 'pause'), [8, 12])
    expect(end).toMatchObject({ progressBy: 'pause', technique: 'pause', targetReps: ceiling })
    expect(end.why).toContain('add a set or try a harder variation')
  })
  it('a session harder than the target effort holds the reps instead (a grind eases one)', () => {
    for (const [rpe, reps] of [[9, 12], [9.5, 11]]) {
      const s = ask(press, at(12, undefined, rpe), [8, 12])
      expect(s).toMatchObject({ kind: 'at-top-weight', targetReps: reps })
      expect(s.progressBy).toBeUndefined()
      expect(s.alternative).toBeUndefined()
    }
  })
  it('the slower way of doing the reps is saved with the session and kept while the load holds', () => {
    const item = draftItemFor(GYM_EXERCISE_BY_ID[press], dumbbellsOnly, at(12 + TOP_WEIGHT_EXTRA_REPS), false, 3, T0 + 2 * DAY)
    expect(item.suggestion?.technique).toBe('tempo')
    const saved = sessionFromDraft({ id: 's', startedAt: T0 + 2 * DAY, locationId: dumbbellsOnly.id, name: 'Push',
      items: [{ ...item, sets: item.sets.map((s) => ({ ...s, done: true, reps: 11 })) }] }, T0 + 2 * DAY + 3_600_000)
    expect(saved.exercises[0].technique).toBe('tempo')
    // A short tempo session repeats at the same weight with the same tempo.
    const next = ask(press, [...at(12 + TOP_WEIGHT_EXTRA_REPS), saved], [8, 12], { now: T0 + 4 * DAY })
    expect(next).toMatchObject({ kind: 'repeat', technique: 'tempo' })
    expect(next.why).toContain(`keeping the ${TECHNIQUE_LABEL.tempo}`)
  })
})

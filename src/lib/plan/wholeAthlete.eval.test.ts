import { afterAll, describe, expect, it, vi } from 'vitest'
import type { EquipmentId, SkillId, StepId } from '../../types'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { GYM_EQUIPMENT } from '../../data/gym/catalog'
import { STEP_BY_ID, stepsOf } from '../../data/progressions'
import { SKILL_PULLUP_PREPARATION } from '../../data/skills/frontLever'
import { finalizeWorkout } from '../../data/workouts'
import { calisthenicsRequest } from './screens'
import { buildPlan } from '../coach'
import { readSignals } from '../signals'
import { skillView, stepOfSkill } from '../skills'
import { compareLiftingDays } from './weekComparison'
import { weekForChoice } from './currentWeek'
import { setLiftingWeekday } from '../gym/state'
import { placementRecord } from '../placement'
import { addDays, dayKey, weekStart } from '../time'
import { familyWorkingSets, HARD_GYM_FAMILY_SETS, setsPerMuscle } from './load'
import type { Muscle } from '../../data/gym/catalog'
import { exposureDays, exposuresOf, GYM_PLACE, keySets, mainSets, makeAthlete, runLoop, SPORT_WEEK, weeksOf, type AthleteCfg, type DayRun, type LoopOpts, type LoopOut } from './wholeAthleteLoop'

/**
 * The whole athlete, closed (round five). A fourteen-year-old whose first
 * priority is the planche — a tuck of about 16 seconds against its 20-second
 * bar, almost at the advanced tuck — who also trains the front lever and the
 * handstand, at home on parallettes and at a gym, with practice on Tuesday
 * evening and a game on Saturday morning. Every day the screens' own
 * recommendation is started and done by a body whose truth is known
 * (`wholeAthleteLoop`), from Monday 5 October 2026 — ten weeks cross the US
 * clock change on 1 November — at 17:00 local time.
 *
 * The yardstick is the same athlete training the planche alone on the same
 * days. Their words: "make sure I won't lose my planche progress … and make
 * sure I'll still improve in the planche and the other skills, plus the gym."
 * The rule this pins is the app's own: the first priority gets every session
 * its rest rule allows on the training days, each with its key hold's kept
 * dose, and the other skills and the gym fill the days it cannot use — the gym
 * pressing every week, lightly beside the planche's days (round 5b).
 *
 * Every bar below was set from a measured run with room under it (the
 * measurement is in the comment beside it): when later work moves one, measure
 * again and say why; do not loosen it to pass. Hold capacity rises with the
 * main sets a skill got, so a plan that thins the planche's sets shows here.
 */

const FROM = new Date(2026, 9, 5)
const CROSSES_A_CLOCK_CHANGE = new Date(2026, 9, 5).getTimezoneOffset() !== new Date(2026, 11, 13).getTimezoneOffset()

const teen = (prefs: AthleteCfg['prefs'] = {}, over: Partial<AthleteCfg> = {}): AthleteCfg => ({
  skills: ['planche', 'frontlever', 'handstand'],
  birthYear: 2012,
  steps: { planche: 'tuck' as StepId, frontlever: 'fl-tuck' as StepId, handstand: 'hs-wall' as StepId },
  prefs: { goals: { strength: 3, power: 2, physique: 4, skills: 5, endurance: 1 }, sportSchedule: SPORT_WEEK, ...prefs },
  ...over,
})
/** The planche alone on the same days: no gym goals, the same schedule and sport. */
const control = (prefs: AthleteCfg['prefs'] = {}): AthleteCfg => ({
  skills: ['planche'],
  birthYear: 2012,
  steps: { planche: 'tuck' as StepId },
  prefs: { goals: { strength: 0, power: 0, physique: 0, skills: 5, endurance: 0 }, sportSchedule: SPORT_WEEK, ...prefs },
})

/** The days, at the fixed hour, with the system clock on each (anything that reads it reads the day being trained). */
function season(cfg: AthleteCfg, days: number, extra: Partial<LoopOpts> = {}, place = GYM_PLACE): LoopOut {
  let start = makeAthlete(cfg)
  if (place !== GYM_PLACE) start = { ...start, gym: { ...start.gym!, locations: start.gym!.locations.map((l) => (l.id === GYM_PLACE.id ? place : l)) } }
  // Almost at an advanced tuck: a 16 s tuck against its 20 s bar, a few seconds of the next shape.
  const truthStart: Record<string, number> = { 'tuck-planche': 16, 'adv-tuck-planche': 4 }
  for (const skill of cfg.skills) {
    const step = STEP_BY_ID[stepOfSkill(start, skill)]
    if (!(step.keyExerciseId in truthStart)) truthStart[step.keyExerciseId] = step.startSec * 1.6
  }
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    return runLoop(start, { from: FROM, days, perSet: 0.08, truthStart, setClock: (t) => vi.setSystemTime(t), ...extra })
  } finally {
    restoreClock()
  }
}
const restoreClock = () => {
  if (process.env.FAKE_NOW) vi.setSystemTime(new Date(process.env.FAKE_NOW))
  else vi.useRealTimers()
}
afterAll(restoreClock)

const handstandGym = { ...GYM_PLACE, equipment: [...GYM_PLACE.equipment, 'wall' as const] }
const threeDays = [0, 45, 0, 45, 0, 45, 0]

it('uses the one place with a wall for handstand practice while keeping the first skill and gym work', () => {
  const out = season({ skills: ['frontlever', 'handstand'], steps: { frontlever: 'fl-hang', handstand: 'hs-wall' },
    birthYear: 2010, active: 'home', kit: ['floor', 'band', 'wall', 'pullup-bar'],
    prefs: { goals: { strength: 3, physique: 3, skills: 4, power: 1, endurance: 0 },
      minutesByDay: [0, 45, 0, 35, 0, 50, 0], placeByDay: [null, 'gym', null, 'home', null, 'gym', null],
      sportSchedule: [{ weekday: 6, kind: 'game', minutes: 70, rpe: 8, legs: true, hour: 12 }] },
  }, 28, { from: new Date(2026, 6, 13, 10), hour: 15, truthStart: { 'active-hang': 22, 'wall-handstand': 20 }, perSet: 0.23 })
  for (const week of weeksOf(out)) {
    const handstands = week.filter((day) => day.skill.some((s) => s.parts.handstand?.key))
    expect(handstands.map((d) => new Date(d.at).getDay())).toEqual([3])
    expect(exposuresOf(week, 'frontlever').length).toBeGreaterThanOrEqual(2)
    expect(week.some((d) => d.gym?.items.length)).toBe(true)
  }
})

it('builds toward both chosen muscles on three long visits while keeping introductory and whole-body work', () => {
  const place = { ...GYM_PLACE, equipment: [...GYM_PLACE.equipment, ...GYM_EQUIPMENT.map((e) => e.id)] }
  const out = season({ skills: [], active: 'gym', birthYear: 1994, prefs: { minutesByDay: [0, 75, 0, 75, 0, 75, 0],
    goals: { skills: 0, strength: 2, physique: 5, power: 0, endurance: 0 }, musclesPriority: ['lats', 'hamstrings'] } }, 42, {}, place)
  const first = out.days.flatMap((d) => d.gym ? [d.gym] : []).slice(0, 2)
  expect(first.every((g) => g.items.reduce((sum, item) => sum + item.sets, 0) <= 8)).toBe(true)
  for (const [index, week] of weeksOf(out).entries()) {
    const start = weekStart(week[0].at)
    const sets = setsPerMuscle([], out.state.gym!.sessions, start, addDays(start, 7))
    expect(sets.chest ?? 0).toBeGreaterThanOrEqual(4)
    expect(sets.quads ?? 0).toBeGreaterThanOrEqual(4)
    if (index >= 3) {
      expect(sets.hamstrings ?? 0).toBeGreaterThanOrEqual(9)
      expect(sets.lats ?? 0).toBeGreaterThanOrEqual(12)
    }
  }
})

describe('one skill and whole-body training on three days', () => {
  it('keeps the planned Thursday Push and Saturday Lower when the athlete logs the home Pull and returns on Thursday', () => {
    const tuesday = new Date(2026, 10, 24, 10)
    const state = makeAthlete({ skills: ['planche'], steps: { planche: 'lean' }, active: 'home', kit: ['floor', 'pullup-bar'], birthYear: 1993,
      prefs: { goals: { skills: 3, physique: 5, strength: 3, endurance: 0, power: 0 }, minutesByDay: [0, 0, 45, 0, 45, 0, 45],
        gymWeekdays: [2], focusByDay: [null, null, 'pull', null, null, null, null], musclesPriority: ['chest', 'chest-upper', 'side-delts'] } })
    state.settings.weeklyGoal = 3
    state.profile.goalStepId = 'tuck'
    const home = state.gym!.locations[0]
    home.equipment = ['floor', 'pullup-bar', 'dumbbells', 'incline-bench']
    state.gym!.locations = [home]
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(tuesday)
    try {
      const forecast = weekForChoice(state, {}, +tuesday)
      expect([0, 2, 4].map((i) => forecast.days[i].plan.gym?.focus)).toEqual(['pull', 'push', 'lower'])
      const out = runLoop(state, { from: tuesday, days: 5, hour: 10, truthStart: { 'planche-lean': 14 }, setClock: vi.setSystemTime })
      expect([0, 2, 4].map((i) => out.days[i].gym?.focus)).toEqual(['pull', 'push', 'lower'])
      for (const i of [2, 4]) {
        expect(out.days[i].skill[0]?.parts.planche?.key).toBeGreaterThanOrEqual(2)
        expect(out.days[i].skill[0].minutes + out.days[i].gym!.estimatedMin).toBeLessThanOrEqual(45)
      }
    } finally { restoreClock() }
  })
  it('keeps two pole practices, one longer, and two lifts after the athlete has demonstrated four controlled pairs', () => {
    const now = +new Date(2026, 10, 9, 17)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    try {
      const state = makeAthlete({ skills: ['flag'], birthYear: 1995, active: 'home', steps: { flag: 'flag-oneleg' }, kit: ['floor', 'wall', 'band', 'pullup-bar'],
        prefs: { goals: { skills: 5, physique: 5, strength: 2, endurance: 0, power: 0 }, musclesPriority: ['hamstrings', 'glutes', 'upper-back'],
          minutesByDay: [0, 45, 0, 45, 0, 30, 0], placeByDay: [null, 'gym', null, 'gym', null, 'home', null] } })
      state.settings.weeklyGoal = 3
      state.gym!.locations[1] = { ...GYM_PLACE, equipment: ['floor', 'pole', 'dumbbells', 'bench'] }
      state.profile.trainingAgeMonths = 24
      for (const [daysAgo, rounds] of [[7, 8], [5, 14]]) {
        const at = addDays(now, -daysAgo)
        state.sessions.push({ id: 'practice' + daysAgo, workoutKind: 'auto', workoutName: 'Flag practice', startedAt: at, endedAt: at + 20 * 60_000,
          stepId: 'foundations', skills: { flag: { stepId: 'flag-oneleg', baseTargetSec: 3 } }, roles: { flag: 'lead' }, completion: 'full',
          sets: Array.from({ length: rounds }, (_, i) => {
            const slip = rounds === 14 && i % 2 === 1
            return { at: at + (i + 1) * 60_000, exerciseId: 'one-leg-flag', kind: 'hold', section: 'main', side: i % 2 ? 'right' : 'left',
              target: 3, value: slip ? 2 : 3.4, rpe: slip ? 9 : 7, form: { rating: slip ? 'slipped' : 'clean', confirmed: true } }
          }) })
      }
      const week = weekForChoice(state, {}, now)
      const days = week.days.filter((d) => d.at < addDays(weekStart(now), 7) && !d.plan.rest)
      const practices = days.filter((d) => d.plan.skill?.skills.includes('flag'))
      expect(practices.map((d) => new Date(d.at).getDay())).toEqual([1, 3])
      expect(practices.every((d) => (d.skillWorkingSets?.flag ?? 0) >= 8)).toBe(true)
      expect(practices.some((d) => !d.plan.skill!.opener && d.plan.minutes === 45)).toBe(true)
      expect(days.filter((d) => d.plan.gym)).toHaveLength(2)
      expect(week.weekTotal.hamstrings).toBeGreaterThanOrEqual(5)
      expect(week.weekTotal['upper-back']).toBeGreaterThanOrEqual(4)
    } finally { restoreClock() }
  })
  it('trains an elbow-flexed pull and the legs on the last gym visit after handstand and lower-body work', () => {
    const monday = new Date(2026, 10, 23, 10)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(monday)
    try {
      const state = makeAthlete({ skills: ['handstand'], steps: { handstand: 'hs-wall' }, active: 'gym', birthYear: 1997,
        kit: ['floor', 'wall', 'box', 'band'], prefs: { minutesByDay: [0, 45, 0, 30, 0, 60, 0],
          placeByDay: [null, 'gym', null, 'home', null, 'gym', null], musclesPriority: ['side-delts', 'lats', 'quads'],
          goals: { strength: 2, physique: 5, skills: 5, power: 0, endurance: 0 } } })
      state.gym!.locations[1] = { ...GYM_PLACE, equipment: ['wall', 'box', 'dumbbells', 'incline-bench', 'lat-pulldown', 'leg-press', 'leg-curl', 'cable', 'cable-row'] }
      state.settings.weeklyGoal = 3
      state.profile.trainingAgeMonths = 3
      const track = state.tracks!.handstand!
      track.repGoal = 'wall-hspu'
      track.assessment = { at: +monday, placedStepId: 'hs-wall', confidence: 'moderate', gapIds: [],
        answers: { wrist: 2, pushups: 12, hollow: 35, 'level:handstand': 1, 'ladder:hspu': 0, experience: 3 } }
      const { days, state: done } = runLoop(state, { from: monday, hour: 10, days: 5,
        truthStart: { 'wall-handstand': 22 }, setClock: (at) => vi.setSystemTime(at) })
      expect(days.filter((d) => d.skill.some((s) => s.parts.handstand?.key))).toHaveLength(2)
      expect(days[4].gym?.items.some((it) => it.sets >= 2 && ['horizontal-pull', 'vertical-pull'].includes(GYM_EXERCISE_BY_ID[it.id].pattern))).toBe(true)
      const sets = setsPerMuscle(done.sessions, done.gym!.sessions, weekStart(+monday), addDays(+monday, 5))
      for (const muscle of ['lats', 'upper-back', 'quads', 'hamstrings'] as const) expect(sets[muscle]).toBeGreaterThanOrEqual(4)
    } finally { restoreClock() }
  })

  it('starts a brief shared handstand session with the assigned press and keeps the warm-up and balance hold', () => {
    const now = new Date(2026, 10, 13, 8).getTime()
    const state = makeAthlete({ skills: ['handstand'], birthYear: 1995, steps: { handstand: 'hs-wall' }, kit: ['wall', 'floor', 'box'] })
    const track = state.tracks!.handstand!
    track.repGoal = 'wall-hspu'
    track.assessment = { at: addDays(now, -12), placedStepId: 'hs-wall', confidence: 'moderate', gapIds: [],
      answers: { wrist: 2, pushups: 22, hollow: 35, 'level:handstand': 1, 'ladder:hspu': 2, experience: 12 } }
    const request = calisthenicsRequest(state, { minutes: 10, skills: ['handstand'], opener: true, kit: ['wall', 'floor', 'box'] })
    const visit = finalizeWorkout(state, request, undefined, now)
    const work = visit.blocks.filter((b) => b.section !== 'warmup' && b.section !== 'cooldown')
    expect(visit.blocks[0].section).toBe('warmup')
    expect(work.map((b) => b.exerciseId)).toEqual(['wall-hspu-negative', 'wall-handstand'])
    expect(visit.minutes).toBeLessThanOrEqual(10)
  })
  it('keeps both skills and trains the chest, shoulders and legs on a three-day front-lever week', () => {
    const place = { ...GYM_PLACE, equipment: ['floor', 'wall', 'pullup-bar', 'dumbbells', 'incline-bench', 'assisted-pullup', 'cable', 'leg-press', 'leg-curl'] as typeof GYM_PLACE.equipment }
    const out = season({ skills: ['frontlever', 'handstand'], active: 'gym', birthYear: 1994,
      steps: { frontlever: 'fl-hang', handstand: 'hs-foundations' }, prefs: { minutesByDay: [0, 0, 45, 0, 45, 0, 45],
        goals: { physique: 5, skills: 5, strength: 1, power: 0, endurance: 0 }, musclesPriority: ['hamstrings'] } }, 28, {}, place)
    for (const [index, week] of weeksOf(out).entries()) {
      const from = weekStart(week[0].at)
      const sets = setsPerMuscle(out.state.sessions, out.state.gym!.sessions, from, addDays(from, 7))
      expect(week.filter((d) => d.skill.some((s) => s.parts.frontlever?.key))).toHaveLength(2)
      expect(keySets(week, 'handstand')).toBeGreaterThanOrEqual(2)
      const day = week.find((d) => d.gym?.focus === 'upper')!
      const upper = day.gym!
      const pulls = upper.items.map((it) => GYM_EXERCISE_BY_ID[it.id]).filter((ex) => ex.compound)
      expect(pulls.some((ex) => ex.pattern === 'horizontal-pull')).toBe(true)
      expect(upper.estimatedMin).toBeLessThanOrEqual(day.plan.gym!.minutes)
      if (index === 0) {
        expect(upper.items.length).toBeLessThanOrEqual(4)
        expect(upper.items.every((it) => it.sets <= 2 && it.targetRpe <= 7)).toBe(true)
        const verticalPractice = new Set<string>(['pullup', ...SKILL_PULLUP_PREPARATION])
        const skillPull = out.state.sessions.some((s) => s.sets.some((set) => set.at >= from && set.at < addDays(from, 7) &&
          verticalPractice.has(set.exerciseId) && set.kind === 'reps' && set.value > 0 && set.section !== 'warmup'))
        expect(skillPull || pulls.some((ex) => ex.pattern === 'vertical-pull')).toBe(true)
      } else {
        expect(pulls.some((ex) => ex.pattern === 'vertical-pull')).toBe(true)
      }
      expect(sets.chest ?? 0).toBeGreaterThanOrEqual(4)
      expect(sets['side-delts'] ?? 0).toBeGreaterThanOrEqual(3)
      expect(sets.quads ?? 0).toBeGreaterThanOrEqual(2)
      expect(sets.hamstrings ?? 0).toBeGreaterThanOrEqual(4)
    }
  })

  it.each([false, true])('keeps an equipped Friday Lower and its lever practice for three weeks (short openers %s)', (shortSkillOpeners) => {
    const from = new Date(2026, 10, 23, 17)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(from)
    try {
      const state = makeAthlete({ skills: ['frontlever', 'handstand'], active: 'home', birthYear: 1993,
        steps: { frontlever: 'fl-tuck', handstand: 'hs-wall' }, kit: ['floor', 'wall', 'band', 'pullup-bar', 'box', 'parallettes'],
        prefs: { goals: { skills: 5, physique: 5, strength: 2, endurance: 0, power: 0 }, minutesByDay: [0, 45, 0, 60, 0, 45, 0],
          placeByDay: [null, 'home', null, 'gym', null, 'gym', null], gymWeekdays: [3, 5],
          focusByDay: [null, null, null, 'push', null, 'lower', null], musclesPriority: ['chest', 'hamstrings'], straightArmRestHours: 48,
          ...(shortSkillOpeners ? { shortSkillOpeners: true } : {}) } })
      state.settings.weeklyGoal = 3
      state.gym!.locations[1] = { ...GYM_PLACE, equipment: ['floor', 'wall', 'pullup-bar', 'dumbbells', 'bench', 'incline-bench', 'cable', 'leg-press', 'leg-curl'] }
      const answers = { wrist: 2, pushups: 12, hollow: 35, pullups: 7, experience: 12, 'level:frontlever': 1, 'level:handstand': 1, 'ladder:hspu': 2 }
      for (const skill of ['frontlever', 'handstand'] as const) state.tracks![skill]!.assessment = placementRecord(skill, answers, +from)
      state.tracks!.handstand!.repGoal = 'wall-hspu'
      const out = runLoop(state, { from, days: 21, perSet: 0.07, truthStart: { 'tuck-front-lever': 12, 'wall-handstand': 20 }, setClock: vi.setSystemTime })
      for (const week of weeksOf(out)) {
        const friday = week.find((d) => new Date(d.at).getDay() === 5)!
        expect(friday.gym?.focus).toBe('lower')
        expect(friday.skill[0]?.parts.frontlever?.key).toBeGreaterThanOrEqual(2)
        expect(friday.skill[0].minutes + friday.gym!.estimatedMin).toBeLessThanOrEqual(45)
        for (const s of ['frontlever', 'handstand'] as const) expect(week.filter((d) => d.skill.some((b) => b.parts[s]?.key)).length).toBeGreaterThanOrEqual(2)
        const start = weekStart(friday.at)
        const volume = setsPerMuscle(out.state.sessions, out.state.gym!.sessions, start, addDays(start, 7))
        for (const m of ['quads', 'hamstrings'] as const) expect(volume[m] ?? 0, m).toBeGreaterThanOrEqual(2)
      }
    } finally {
      if (process.env.FAKE_NOW) vi.setSystemTime(new Date(process.env.FAKE_NOW))
      else vi.useRealTimers()
    }
  })

  it.each([45, 60])('keeps handstand in a front-lever week with two reserved lifting visits and %i minutes per day', (minutes) => {
    const from = new Date(2026, 10, 2, 17)
    const state = makeAthlete({ skills: ['frontlever', 'handstand'], steps: { frontlever: 'fl-tuck', handstand: 'hs-wall' },
      birthYear: 1986, active: 'gym', kit: ['floor', 'wall', 'band', 'pullup-bar', 'box'],
      prefs: { goals: { skills: 5, physique: 5, strength: 3, power: 0, endurance: 0 }, musclesPriority: ['lats', 'hamstrings'],
        minutesByDay: [0, minutes, 0, minutes, 0, minutes, 0], placeByDay: [null, 'gym', null, 'gym', null, 'gym', null], straightArmRestHours: 48 } })
    state.settings.weeklyGoal = 3
    const gym = state.gym!
    gym.locations[1] = { ...GYM_PLACE, equipment: [...GYM_PLACE.equipment, 'wall', 'floor'] }
    gym.prefs = setLiftingWeekday(setLiftingWeekday(gym.prefs!, 3, true), 5, true)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(from)
    try {
      const trained = runLoop(state, { from, days: 28, hour: 17, perSet: 0.05,
        truthStart: { 'tuck-front-lever': 11, 'wall-handstand': 25 }, setClock: vi.setSystemTime })
      for (const week of weeksOf(trained)) {
        expect(week.filter((d) => d.gym).map((d) => new Date(d.at).getDay())).toEqual(expect.arrayContaining([3, 5]))
        expect(keySets(week, 'handstand')).toBeGreaterThanOrEqual(2)
        expect(week.filter((d) => d.skill.some((s) => s.parts.frontlever?.key)).length).toBeGreaterThanOrEqual(2)
        expect(keySets(week, 'frontlever')).toBeGreaterThanOrEqual(8)
        const start = weekStart(week[0].at)
        expect(setsPerMuscle(trained.state.sessions, trained.state.gym!.sessions, start, addDays(start, 7)).hamstrings).toBeGreaterThanOrEqual(4)
      }
    } finally { restoreClock() }
  })

  it.each([
    [0, 60, 0, 0, 60, 0, 0],
    [0, 60, 0, 60, 0, 60, 0],
    [0, 60, 60, 0, 60, 0, 60],
    [0, 60, 60, 60, 0, 60, 60],
  ].map((minutesByDay) => ({ minutesByDay })))('builds a beginner’s lifting volume gradually on $minutesByDay', ({ minutesByDay }) => {
    const out = season({ skills: [], birthYear: 1991, active: 'gym', prefs: {
      minutesByDay, musclesPriority: ['side-delts', 'biceps'],
      goals: { physique: 5, strength: 3, skills: 0, power: 0, endurance: 0 },
    } }, 42)
    const weeks = weeksOf(out).map((week) => week.flatMap((d) => d.gym ? [d.gym.items.reduce((n, item) => n + item.sets, 0)] : []))
    const visits = weeks.flat()
    expect(visits.slice(0, 2)).toEqual([8, 8])
    for (const [i, week] of weeks.entries()) {
      expect(week.length).toBe(minutesByDay.filter(Boolean).length)
      expect(Math.max(...week)).toBeLessThanOrEqual(10 + i * 2)
      if (i > 0) expect(Math.max(...week)).toBeLessThanOrEqual(Math.max(...weeks.slice(0, i).flat()) + 2)
    }
    expect(Math.max(...weeks[5])).toBeGreaterThan(Math.max(...weeks[0]))
  })

  it.each(['planche', 'frontlever'] as const)('trains the opposing upper-body muscles and both legs alongside %s', (lead) => {
    const cfg: AthleteCfg = { skills: [lead], birthYear: 1993, active: 'gym', steps: { planche: 'lean', frontlever: 'fl-tuck' },
      prefs: { goals: { strength: 3, skills: 3, physique: 5, power: 0, endurance: 0 }, minutesByDay: threeDays } }
    const out = season(cfg, 28)
    for (const week of weeksOf(out)) {
      const start = weekStart(week[0].at)
      const sets = setsPerMuscle(out.state.sessions, out.state.gym!.sessions, start, addDays(start, 7))
      expect(sets[lead === 'planche' ? 'lats' : 'chest'] ?? 0).toBeGreaterThanOrEqual(4)
      expect(Math.min(sets.quads ?? 0, sets.hamstrings ?? 0)).toBeGreaterThanOrEqual(2)
      expect(week.filter((d) => d.skill.some((s) => (s.parts[lead]?.key ?? 0) > 0)).length).toBeGreaterThanOrEqual(2)
    }
  })
  it('uses three 15-minute visits for real handstand practice and lifts within the available time', () => {
    for (const birthYear of [1993, 2012]) {
      const out = season({ skills: ['handstand'], birthYear, steps: { handstand: 'hs-wall' }, kit: ['floor', 'wall'],
        prefs: { minutesByDay: [0, 15, 0, 15, 0, 15, 0], goals: { physique: 5, strength: 3, skills: 3, power: 0, endurance: 0 } } }, 35)
      for (const week of weeksOf(out)) {
        expect(week.filter((day) => day.skill.length || day.gym)).toHaveLength(3)
        expect(keySets(week, 'handstand')).toBeGreaterThanOrEqual(2)
        expect(week.some((day) => day.gym?.items.some((item) => item.sets >= 2))).toBe(true)
        for (const day of week) for (const session of day.skill) expect(session.minutes).toBeLessThanOrEqual(15)
      }
    }
  })

  it('gives the leading goal more visits in matched beginner handstand and physique weeks', () => {
    const place = { ...GYM_PLACE, equipment: ['floor', 'wall'] as typeof GYM_PLACE.equipment }
    for (const minutes of [15, 45]) {
      for (const [skills, physique, practices] of [[5, 1, 2], [1, 5, 1]]) {
        const out = season({ skills: ['handstand'], birthYear: 2012, active: 'home', kit: ['floor', 'wall'],
          prefs: { minutesByDay: [0, minutes, 0, minutes, 0, minutes, 0], goals: { skills, physique, strength: 0, power: 0, endurance: 0 } } }, 42, {}, place)
        for (const week of weeksOf(out)) {
          const visits = week.filter((d) => d.skill.some((s) => (s.parts.handstand?.key ?? 0) > 0)).length
          if (skills > physique) expect(visits).toBeGreaterThanOrEqual(practices)
          else if (minutes === 15) expect(visits).toBe(practices)
          expect(week.some((d) => d.gym)).toBe(true)
          expect(week.flatMap((d) => d.plan.reasons).some((r) => r.includes('your sport leaves'))).toBe(false)
        }
      }
    }
  })

  it.each([15, 19, 20, 21, 25])('fits presses and knee and hip work into six weeks of %i-minute home lifting', (minutes) => {
    const place = { ...GYM_PLACE, equipment: ['floor', 'wall'] as typeof GYM_PLACE.equipment }
    const out = season({ skills: [], birthYear: 1993, active: 'home', kit: ['floor', 'wall'],
      prefs: { minutesByDay: [0, minutes, 0, minutes, 0, minutes, 0], goals: { skills: 0, physique: 5, strength: 2, power: 0, endurance: 0 } } }, 42, {}, place)
    for (const week of weeksOf(out)) {
      const start = weekStart(week[0].at)
      const sets = setsPerMuscle([], out.state.gym!.sessions, start, addDays(start, 7))
      expect(week.filter((d) => d.gym)).toHaveLength(3)
      for (const muscle of ['chest', 'quads', 'hamstrings'] as const) expect(sets[muscle] ?? 0, muscle).toBeGreaterThanOrEqual(2)
      for (const day of week) if (day.gym) expect(day.gym.estimatedMin).toBeLessThanOrEqual(minutes)
    }
  })

  it('keeps knee and hip work in default planche weeks while retaining all three skill practices', () => {
    const out = season({ skills: ['planche'], birthYear: 1993, steps: { planche: 'lean' }, prefs: { minutesByDay: threeDays } }, 28)
    for (const week of weeksOf(out)) {
      const start = weekStart(week[0].at)
      const sets = setsPerMuscle(out.state.sessions, out.state.gym!.sessions, start, addDays(start, 7))
      expect(sets.hamstrings ?? 0).toBeGreaterThanOrEqual(2)
      expect(sets.quads ?? 0).toBeGreaterThanOrEqual(4)
      expect(week.filter((d) => d.skill.some((s) => (s.parts.planche?.key ?? 0) > 0))).toHaveLength(3)
    }
  })
  it('practises a sole handstand goal at least twice per week at home', () => {
    const cfg: AthleteCfg = { skills: ['handstand'], birthYear: 1993, active: 'home', kit: ['floor', 'wall'],
      steps: { handstand: 'hs-wall' }, prefs: { minutesByDay: threeDays } }
    const out = season(cfg, 28, {}, { ...GYM_PLACE, equipment: ['floor', 'wall'] })
    for (const week of weeksOf(out)) {
      expect(week.filter((d) => d.skill.some((s) => (s.parts.handstand?.key ?? 0) > 0)).length).toBeGreaterThanOrEqual(2)
      expect(week.some((d) => d.gym)).toBe(true)
    }
  })
})
const handstandAthlete = (fourDays: boolean): AthleteCfg => ({
  skills: ['handstand', 'frontlever'], birthYear: 1991, active: 'gym',
  steps: { handstand: 'hs-wall', frontlever: 'fl-tuck' }, kit: ['floor', 'wall', 'pullup-bar'],
  prefs: {
    goals: { strength: 3, power: 0, physique: 4, skills: 4, endurance: 0 },
    minutesByDay: fourDays ? [0, 60, 60, 0, 60, 0, 60] : [0, 45, 0, 45, 0, 45, 0],
    musclesPriority: fourDays ? ['calves', 'side-delts'] : ['chest', 'hamstrings'],
  },
})

describe('mixed handstand and front lever weeks', () => {
  it('uses the better-equipped studio days while keeping two handstand practices in the same three visits', () => {
    const now = new Date(2026, 10, 24, 18).getTime()
    const state = makeAthlete({ skills: ['handstand'], birthYear: 1996, steps: { handstand: 'hs-wall' }, active: 'gym', kit: ['floor', 'wall'],
      prefs: { minutesByDay: [0, 0, 45, 0, 45, 0, 75], placeByDay: [null, null, 'gym', null, 'home', null, 'gym'],
        goals: { skills: 4, physique: 3, strength: 3, power: 2, endurance: 1 }, musclesPriority: ['chest', 'quads'] } })
    const place = { ...handstandGym, equipment: ['wall', 'dumbbells', 'bench', 'cable', 'assisted-pullup', 'leg-press', 'leg-curl', 'track'] as typeof GYM_PLACE.equipment }
    state.gym = { ...state.gym!, locations: [state.gym!.locations[0], place] }
    state.settings = { ...state.settings, weeklyGoal: 3 }
    state.profile = { ...state.profile, trainingAgeMonths: 12 }
    state.tracks!.handstand!.assessment = { at: now - 60_000, placedStepId: 'hs-wall', confidence: 'moderate', gapIds: [],
      answers: { pushups: 12, hollow: 35, wrist: 2, 'level:handstand': 1, 'ladder:hspu': 0, experience: 12 } }
    const week = weekForChoice(state, {}, now)
    const visits = week.days.filter((d) => d.day <= '2026-11-29' && (d.plan.skill || d.plan.gym))
    expect(visits).toHaveLength(3)
    expect(visits.filter((d) => d.plan.gym?.placeId === 'gym').length).toBeGreaterThanOrEqual(2)
    expect(visits.filter((d) => d.skillWorkingSets?.handstand).length).toBeGreaterThanOrEqual(2)
    expect(week.weekTotal.quads).toBeGreaterThanOrEqual(8)
  })
  it('uses the time left after lever practice for muscle work on a four-day split between home and the gym', () => {
    const now = +new Date(2026, 7, 3, 10)
    const state = makeAthlete({ skills: ['frontlever'], birthYear: 1995, active: 'gym', steps: { frontlever: 'fl-advtuck' },
      kit: ['floor', 'band', 'box'], prefs: { goals: { skills: 5, physique: 5, strength: 3, endurance: 0, power: 0 },
        minutesByDay: [0, 60, 30, 0, 60, 0, 60], placeByDay: [null, 'gym', 'home', null, 'gym', null, 'gym'] } })
    const week = weekForChoice(state, {}, now)
    const visits = week.days.filter((d) => d.day <= '2026-08-09' && d.kind !== 'rest')
    expect(visits).toHaveLength(4)
    expect(visits.filter((d) => d.plan.gym?.placeId === 'gym' && (d.skillWorkingSets?.frontlever ?? 0) >= 3)).toHaveLength(3)
    expect(visits.find((d) => d.day === '2026-08-04')?.plan.gym?.placeId).toBe('home')
    for (const m of ['chest', 'quads', 'hamstrings'] as const) expect(week.weekTotal[m]).toBeGreaterThanOrEqual(5)
  })
  it('puts handstand practice into the actual weeks of a strength and power athlete with a Thursday game', () => {
    const cfg: AthleteCfg = { skills: ['handstand'], birthYear: 1997, steps: { handstand: 'hs-float' }, active: 'gym',
      prefs: { goals: { skills: 2, physique: 2, strength: 5, power: 5, endurance: 0 }, minutesByDay: [0, 65, 0, 65, 0, 65, 65],
        gymWeekdays: [1, 3, 6], sportSchedule: [{ weekday: 4, kind: 'game', minutes: 70, rpe: 8, legs: true, hour: 18 }] } }
    const out = season(cfg, 56, { from: new Date(2027, 1, 15) }, handstandGym)
    for (const week of weeksOf(out)) {
      expect(week.filter((d) => d.gym).length).toBeGreaterThanOrEqual(3)
      expect(keySets(week, 'handstand')).toBeGreaterThan(0)
    }
  })
  it('fits the 90-degree hold, legs and upper back into three shared visits and prices a shorter opener', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const now = new Date(2026, 10, 23, 10).getTime()
    vi.setSystemTime(now)
    try {
      const state = makeAthlete({ skills: ['ninety'], steps: { ninety: 'n90-lean' }, kit: ['floor'], active: 'gym', birthYear: 1995,
        prefs: { goals: { strength: 3, skills: 5, physique: 5, power: 2, endurance: 1 }, musclesPriority: ['upper-back', 'quads', 'hamstrings'],
          minutesByDay: [0, 45, 0, 45, 0, 45, 0], placeByDay: [null, 'gym', null, 'gym', null, 'gym', null] } })
      const gym = state.gym!
      gym.locations[1] = { ...GYM_PLACE, equipment: ['floor', 'pullup-bar', 'wall', 'dumbbells', 'barbell', 'incline-bench', 'bench', 'squat-rack', 'cable-row', 'leg-press', 'leg-curl', 'track'] }
      state.settings.weeklyGoal = 3
      state.tracks!.ninety!.assessment = { at: now, answers: { wrist: 2, pushups: 12, hollow: 35, 'level:ninety': 0, 'ladder:ninety-pushup': 0, experience: 0 },
        placedStepId: 'n90-lean', confidence: 'moderate', gapIds: [] }
      // A first-time lifter already gets their introductory dose in the longer-opener week.
      // Giving up skill practice for unused lifting minutes would buy no priority-muscle work.
      const novice = compareLiftingDays(state, {}, now)!
      expect(novice.compact).toBeUndefined()
      for (const muscle of gym.prefs!.musclesPriority) expect(novice.current.muscleSets[muscle]).toBeGreaterThanOrEqual(6)
      const trained = { ...state, gym: { ...gym, sessions: [...gym.sessions] } }
      for (const daysAgo of [21, 18, 14, 11, 7, 4]) {
        const at = addDays(now, -daysAgo)
        trained.gym.sessions.push({ id: 'training-' + daysAgo, name: 'Full body', locationId: GYM_PLACE.id,
          startedAt: at, endedAt: at + 45 * 60_000, exercises: ['goblet-squat', 'db-row', 'leg-curl', 'db-bench-press'].map((exerciseId) => ({
            exerciseId, repRange: [8, 12], targetRpe: 7,
            sets: Array.from({ length: 4 }, (_, i) => ({ at: at + (i + 1) * 120_000, reps: 10, kg: 16, rpe: 7 })),
          })) })
      }
      const { current, compact } = compareLiftingDays(trained, {}, now)!
      expect(current.gymDays).toBe(3)
      expect(current.practiceDays.ninety).toBe(3)
      expect(compact?.practiceDays.ninety).toBe(3)
      expect(compact!.remainingSkillSets.ninety).toBeLessThan(current.remainingSkillSets.ninety!)
      // The shorter opener's minutes buy lifting for the athlete's priorities: none of them loses a set, and together they
      // gain. It once read the quads alone, which gained only while a full-body day's pull could be a scapular pull-up;
      // since the day's pull is its row (the generator stress test, 2026-11-26) the minutes go to the hamstrings and back.
      const priorities = gym.prefs!.musclesPriority
      for (const m of priorities) expect(compact!.muscleSets[m] ?? 0, m).toBeGreaterThanOrEqual(current.muscleSets[m] ?? 0)
      const funded = (o: typeof current) => priorities.reduce((n, m) => n + (o.muscleSets[m] ?? 0), 0)
      expect(funded(compact!)).toBeGreaterThan(funded(current))
      const shorter = { ...trained, gym: { ...trained.gym, prefs: { ...gym.prefs!, shortSkillOpeners: true as const } } }
      const week = weekForChoice(shorter, {}, now)
      expect(week.weekTotal).toEqual(compact!.muscleSets)
      for (const visit of week.remainingLifts) {
        const skill = week.days.find((d) => dayKey(d.at) === dayKey(visit.at))?.plan.skill
        expect(skill?.skills).toEqual(['ninety'])
        expect(visit.estimatedMin + skill!.minutes).toBeLessThanOrEqual(45)
      }
    } finally { restoreClock() }
  })
  it('compares a real alternative in the same 135 minutes and application reproduces its muscle sets', () => {
    const cfg = handstandAthlete(false)
    cfg.skills = ['handstand', 'frontlever', 'planche']
    cfg.steps = { ...cfg.steps, planche: 'tuck' }
    cfg.prefs = { ...cfg.prefs, goals: { strength: 3, skills: 4, physique: 5, power: 0, endurance: 0 }, musclesPriority: ['chest', 'quads'] }
    const state = makeAthlete(cfg)
    state.gym = { ...state.gym!, locations: state.gym!.locations.map((l) => l.id === GYM_PLACE.id ? handstandGym : l) }
    const now = new Date(2026, 9, 5, 17).getTime()
    const { current, alternative } = compareLiftingDays(state, {}, now)!
    expect(alternative).toBeDefined()
    const next = alternative!
    expect(next.practiceDays.handstand).toBeGreaterThan(0)
    expect((next.muscleSets.chest ?? 0) + (next.muscleSets.quads ?? 0)).toBeGreaterThan((current.muscleSets.chest ?? 0) + (current.muscleSets.quads ?? 0))
    const prefs = state.gym.prefs!
    const updated = { ...state, gym: { ...state.gym, prefs: { ...prefs, extraGymDate: next.gymDate } } }
    expect(weekForChoice(updated, {}, now).weekTotal).toEqual(next.muscleSets)
    expect(prefs.minutesByDay.reduce((a, b) => a + b)).toBe(135)
  })
  it('keeps a chosen gym weekday across two locations and prices the remaining progression sets for both skills', () => {
    const cfg: AthleteCfg = { skills: ['frontlever', 'handstand'], active: 'home', birthYear: 1994,
      kit: ['floor', 'wall', 'pullup-bar', 'rings'], steps: { frontlever: 'fl-advtuck', handstand: 'hs-float' },
      prefs: { goals: { skills: 4, physique: 5, strength: 3, endurance: 0, power: 0 }, musclesPriority: ['chest-upper', 'side-delts', 'calves'],
        minutesByDay: [0, 45, 75, 0, 45, 0, 75], placeByDay: [null, 'home', 'gym', null, 'home', null, 'gym'],
        sportSchedule: [{ weekday: 3, kind: 'climb', minutes: 75, rpe: 8, legs: false, upperPull: true, hour: 17 }] } }
    const state = makeAthlete(cfg)
    const now = new Date(2026, 9, 5, 17).getTime()
    const { current, alternative } = compareLiftingDays(state, {}, now)!
    expect(alternative?.gymDate).toBe('2026-10-10')
    expect(alternative?.remainingSkillSets).toEqual(current.remainingSkillSets)
    expect(current.remainingSkillSets.frontlever).toBeGreaterThan(0)
    expect(current.remainingSkillSets.handstand).toBeGreaterThan(0)
    cfg.prefs = setLiftingWeekday(state.gym!.prefs!, 6, true)
    const out = season(cfg, 28)
    for (const week of weeksOf(out)) {
      const saturday = week.find((d) => new Date(d.at).getDay() === 6)!
      expect(saturday.plan.gym?.placeId).toBe('gym')
      expect(keySets(week, 'frontlever')).toBeGreaterThan(0)
      expect(keySets(week, 'handstand')).toBeGreaterThan(0)
    }
  })
  it('keeps the first-ranked handstand ahead of a second-ranked lever when physique is the highest goal', () => {
    const cfg = handstandAthlete(false)
    cfg.prefs = { ...cfg.prefs, goals: { strength: 3, skills: 4, physique: 5, power: 0, endurance: 0 }, musclesPriority: ['chest', 'quads'] }
    const out = season(cfg, 28, {}, handstandGym)
    for (const week of weeksOf(out)) {
      const touches = (skill: SkillId) => week.filter((d) => d.skill.some((s) => (s.parts[skill]?.main ?? 0) > 0)).length
      expect(touches('handstand'), dayKey(week[0].at)).toBeGreaterThanOrEqual(2)
      expect(touches('frontlever')).toBeGreaterThanOrEqual(1)
      expect(touches('handstand')).toBeGreaterThanOrEqual(touches('frontlever'))
      expect(week.filter((d) => d.gym).length).toBeGreaterThanOrEqual(2)
    }
  })
  it.each(['adult', 'teen'] as const)('gives all three skills and the legs actual work every week for the %s on three training days', (age) => {
    const youth = age === 'teen'
    const minutes = youth ? 60 : 45
    const cfg: AthleteCfg = {
      skills: youth ? ['planche', 'handstand', 'frontlever'] : ['frontlever', 'planche', 'handstand'],
      birthYear: youth ? 2012 : 1990, active: 'gym', kit: ['floor', 'wall', 'parallettes', 'pullup-bar'],
      steps: { handstand: 'hs-wall', frontlever: 'fl-tuck', planche: 'tuck' },
      prefs: {
        goals: { skills: youth ? 5 : 4, physique: 4, strength: youth ? 3 : 4, power: 0, endurance: 0 },
        musclesPriority: youth ? ['chest', 'side-delts'] : ['lats', 'quads'],
        minutesByDay: [0, minutes, 0, minutes, 0, minutes, 0],
        sportSchedule: youth ? [{ weekday: 6, kind: 'game', minutes: 75, rpe: 8, legs: true, hour: 8 }] : [],
      },
    }
    const out = season(cfg, 42, {}, handstandGym)
    for (const week of weeksOf(out)) {
      for (const skill of cfg.skills) expect(mainSets(week, skill), dayKey(week[0].at) + ' ' + skill).toBeGreaterThan(0)
      expect(week.some((d) => d.gym?.items.some((item) => GYM_EXERCISE_BY_ID[item.id].primary.some((m) => m === 'quads' || m === 'hamstrings'))),
        dayKey(week[0].at) + ' lower-body lift').toBe(true)
    }
  })

  it.each([false, true])('keeps both skills and works both chosen muscles over six weeks (four days: %s)', (fourDays) => {
    const cfg = handstandAthlete(fourDays)
    const out = season(cfg, 42, { perSet: 0.04, truthStart: { 'wall-handstand': 30, 'tuck-front-lever': 8 } }, handstandGym)
    const weeks = weeksOf(out)
    const totals: Partial<Record<Muscle, number>> = {}
    for (const [index, week] of weeks.entries()) {
      const start = weekStart(week[0].at)
      const sets = setsPerMuscle(out.state.sessions, out.state.gym!.sessions, start, addDays(start, 7))
      for (const m of cfg.prefs!.musclesPriority!) {
        const dose = sets[m] ?? 0
        totals[m] = (totals[m] ?? 0) + dose
        // Two introductory visits cap at eight sets. On the strict split the
        // athlete no longer gets calf sets on upper days or raises on leg days.
        expect(dose, dayKey(start) + ' ' + m).toBeGreaterThanOrEqual(fourDays && !index ? 4 : 6)
      }
      for (const skill of cfg.skills) expect(keySets(week, skill), dayKey(start) + ' ' + skill).toBeGreaterThan(0)
    }
    for (const m of cfg.prefs!.musclesPriority!) expect(totals[m]! / weeks.length, m).toBeGreaterThanOrEqual(fourDays ? 9 : 6)
  })

  it('still practices the first skill after missing Monday of the second week', () => {
    const first = season(handstandAthlete(false), 7, {}, handstandGym)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const next = runLoop(first.state, {
        from: new Date(addDays(FROM.getTime(), 8)), days: 5,
        truthStart: { 'wall-handstand': 30, 'tuck-front-lever': 8 }, setClock: (t) => vi.setSystemTime(t),
      })
      expect(keySets(next.days, 'handstand')).toBeGreaterThan(0)
      expect(keySets(next.days, 'frontlever')).toBeGreaterThan(0)
      expect(next.days.some((d) => d.gym?.items.some((item) => GYM_EXERCISE_BY_ID[item.id].primary.includes('hamstrings')))).toBe(true)
    } finally {
      restoreClock()
    }
  })

  it('keeps earned freestanding balance and lever practice across six weeks at a park without a wall', () => {
    const kit: EquipmentId[] = ['floor', 'pullup-bar', 'rings', 'dip-bars', 'band', 'box']
    const park = { ...GYM_PLACE, name: 'Park', equipment: kit }
    const cfg: AthleteCfg = { skills: ['handstand', 'frontlever'], steps: { handstand: 'hs-free', frontlever: 'fl-tuck' },
      kit, active: 'gym', birthYear: 1983, prefs: { minutesByDay: [0, 45, 0, 45, 0, 45, 0], placeByDay: Array(7).fill('gym'),
        musclesPriority: ['side-delts', 'quads'], goals: { skills: 5, physique: 5, strength: 3, power: 0, endurance: 0 } } }
    const run = season(cfg, 42, { truthStart: { 'freestanding-handstand': 18, 'tuck-front-lever': 12 } }, park)
    for (const week of weeksOf(run)) for (const skill of cfg.skills) expect(mainSets(week, skill), skill + ' ' + dayKey(week[0].at)).toBeGreaterThan(0)
    expect(run.state.sessions.flatMap((s) => s.sets).some((s) => ['wall-handstand', 'wall-float', 'wall-plank'].includes(s.exerciseId))).toBe(false)
  })
})

/** The first priority's key-hold working sets, mixed against the control, over the weeks after the first. */
const doseRatio = (mixed: LoopOut, ctrl: LoopOut, weeks?: number) => {
  const after = (out: LoopOut) => weeksOf(out).slice(1, weeks).flat()
  return keySets(after(mixed), 'planche') / keySets(after(ctrl), 'planche')
}

/** Every exposure the control had, the mixed athlete had too, and each one carried its dose. */
function expectExposures(mixed: LoopOut, ctrl: LoopOut, ctrlDays?: DayRun[]) {
  const mine = exposuresOf(mixed.days, 'planche')
  const theirs = exposuresOf(ctrlDays ?? ctrl.days, 'planche')
  expect(mine.length, 'as many first-priority sessions as the planche alone').toBe(theirs.length)
  const thin = mine.filter((e) => !e.full).map((e) => dayKey(e.at))
  expect(thin, 'each one with its key hold’s kept dose').toEqual([])
}

/** Each planche step the control reached, the mixed athlete reached within a week of it. */
function expectSteps(mixed: LoopOut, ctrl: LoopOut) {
  for (const step of stepsOf('planche')) {
    const theirs = ctrl.reached.get(step.id)
    if (!theirs) continue
    const mine = mixed.reached.get(step.id)
    expect(mine, `${step.id}: reached by the planche alone on ${theirs}`).toBeDefined()
    const late = (new Date(`${mine}T12:00:00`).getTime() - new Date(`${theirs}T12:00:00`).getTime()) / 86_400_000
    expect(late, `${step.id}: ${mine} against ${theirs}`).toBeLessThanOrEqual(7)
  }
}

/** Calendar days between two moments, as the rest rule counts planned days. */
const daysApart = (a: number, b: number) => Math.round(Math.abs(new Date(a).setHours(0, 0, 0, 0) - new Date(b).setHours(0, 0, 0, 0)) / 86_400_000)

/**
 * The gym presses every week (round 5b), and next to the planche only lightly: every calendar week has a chest press
 * at the gym; no gym session inside the rest rule of a planche session on another day is a hard pressing session (the
 * count `familyEvents` reads); and every planche day planned on a light pressing day happened. Returns how many light
 * pressing days the run had, so a variant can say it reached the check.
 */
function expectWeeklyPressing(mixed: LoopOut, restHours: number): number {
  const unpressed = weeksOf(mixed)
    .map((week, w) => ({ w: w + 1, pressed: week.some((d) => d.gym?.chestPress) }))
    .filter((x) => !x.pressed)
    .map((x) => `week ${x.w}`)
  expect(unpressed, 'weeks with no chest press at the gym').toEqual([])
  const planche = exposuresOf(mixed.days, 'planche').map((e) => e.at)
  const happened = new Set(planche.map(dayKey))
  const last = dayKey(mixed.days[mixed.days.length - 1].at)
  let light = 0
  for (const d of mixed.days) {
    if (!d.gym) continue
    const session = mixed.state.gym!.sessions.find((g) => g.startedAt === d.gym!.at)!
    const beside = planche.filter((t) => dayKey(t) !== dayKey(d.at) && daysApart(t, d.at) * 24 < restHours)
    if (beside.length) {
      expect(familyWorkingSets(session.exercises).push, `${dayKey(d.at)} ${d.gym.focus} beside the planche on ${beside.map(dayKey).join(', ')}`).toBeLessThan(HARD_GYM_FAMILY_SETS)
    }
    if (!d.plan.gym?.lightPress) continue
    light++
    // Nothing the light day did moved a planche day planned when it was trained.
    const missing = exposureDays(d.week, 'planche').filter((day) => day <= last && !happened.has(day))
    expect(missing, `${dayKey(d.at)}: planche days planned that day`).toEqual([])
  }
  return light
}

describe('the whole athlete: the planche first, then the rest (round five)', () => {
  it('keeps a gym-only athlete’s Tuesday usable after Monday’s priority work', () => {
    const run = season({
      skills: ['planche'], steps: { planche: 'foundations' }, active: 'home', birthYear: 1994,
      prefs: { minutesByDay: [0, 60, 60, 0, 60, 0, 60], musclesPriority: ['quads', 'side-delts'],
        goals: { skills: 0, physique: 5, strength: 2, endurance: 0, power: 0 } },
    }, 28, { from: new Date(2026, 9, 26) })
    for (const week of weeksOf(run)) {
      expect(week.filter((d) => d.gym?.items.length).map((d) => new Date(d.at).getDay())).toEqual([1, 2, 4, 6])
      expect(week.flatMap((d) => d.skill)).toHaveLength(0)
    }
  })

  it('shifts real training time between skills and lifting when goal priorities reverse', () => {
    const run = (skills: number, physique: number) => season({
      skills: ['planche', 'frontlever'], steps: { planche: 'tuck', frontlever: 'fl-tuck' },
      active: 'home', kit: ['floor', 'parallettes', 'wall'], birthYear: 1994,
      prefs: { minutesByDay: [0, 60, 0, 60, 0, 60, 0], musclesPriority: ['quads', 'side-delts'],
        goals: { skills, physique, strength: 2, endurance: 0, power: 0 } },
    }, 28, { from: new Date(2026, 9, 26) })
    const skillFirst = run(5, 1), gymFirst = run(1, 5)
    const sets = (o: LoopOut) => o.days.flatMap((d) => d.gym?.items ?? []).reduce((n, it) => n + it.sets, 0)
    expect(sets(gymFirst)).toBeGreaterThan(sets(skillFirst) * 1.15)
    expect(keySets(skillFirst.days, 'planche')).toBeGreaterThan(keySets(gymFirst.days, 'planche'))
    for (const o of [skillFirst, gymFirst]) {
      expect(keySets(o.days, 'frontlever')).toBeGreaterThan(0)
      expect(o.days.some((d) => d.gym?.focus === 'lower')).toBe(true)
    }
  })

  it.each([20, 45])('makes time for both skills and both chosen muscles across short %i-minute weeks', (minutes) => {
    const mixed = season({
      skills: ['planche', 'frontlever'], birthYear: 1995, active: 'gym', kit: ['floor', 'parallettes', 'pullup-bar'],
      steps: { planche: 'tuck', frontlever: 'fl-tuck' },
      prefs: { minutesByDay: [0, minutes, 0, 0, minutes, 0, 0], musclesPriority: ['quads', 'side-delts'],
        goals: { skills: 5, physique: 5, strength: 3, endurance: 1, power: 1 } },
    }, 28)
    for (const skill of ['planche', 'frontlever'] as const) {
      expect(mixed.days.filter((d) => d.skill.some((s) => (s.parts[skill]?.main ?? 0) > 0)).length, skill).toBeGreaterThanOrEqual(2)
    }
    for (const week of weeksOf(mixed)) {
      const ids = week.flatMap((d) => d.gym?.items.map((i) => GYM_EXERCISE_BY_ID[i.id]) ?? [])
      expect(ids.some((e) => e.primary.includes('quads'))).toBe(true)
      expect(ids.some((e) => e.pattern === 'lateral-raise'), ids.map((e) => e.name).join(', ')).toBe(true)
    }
  })
  it('keeps skill practice and loggable gym work in a floor-only beginner’s two short days', () => {
    const mixed = season({
      skills: ['planche'], steps: { planche: 'foundations' }, kit: ['floor'], active: 'home', birthYear: 1995,
      prefs: { minutesByDay: [0, 30, 0, 0, 30, 0, 0], musclesPriority: ['quads', 'lats'], goals: { skills: 4, physique: 4, strength: 3, endurance: 1, power: 1 } },
    }, 35, {}, { ...GYM_PLACE, equipment: ['floor'] })
    for (const week of weeksOf(mixed)) {
      expect(week.some((d) => d.skill.length)).toBe(true)
      expect(week.some((d) => d.gym?.items.length)).toBe(true)
    }
  })
  it.each([
    [0, 45, 0, 45, 0, 45, 0],
    [0, 60, 60, 0, 60, 0, 60],
  ].map((minutesByDay) => ({ minutesByDay })))('trains legs and both skills over four balanced weeks at $minutesByDay', ({ minutesByDay }) => {
    const mixed = season({
      skills: ['planche', 'frontlever'], birthYear: 1994, active: 'gym',
      steps: { planche: 'tuck', frontlever: 'fl-tuck' },
      prefs: { minutesByDay, goals: { strength: 3, physique: 5, skills: 5, power: 1, endurance: 1 } },
    }, 28)
    for (const week of weeksOf(mixed)) {
      const patterns = week.flatMap((d) => (d.gym?.items ?? []).map((it) => GYM_EXERCISE_BY_ID[it.id].pattern))
      expect(patterns.some((p) => p === 'squat' || p === 'lunge')).toBe(true)
      expect(patterns).toContain('hinge')
      expect(exposuresOf(week, 'planche').length).toBeGreaterThanOrEqual(2)
      expect(week.some((d) => d.skill.some((s) => (s.parts.frontlever?.main ?? 0) > 0))).toBe(true)
    }
  })

  it.each([
    { name: 'two days a week', minutesByDay: [0, 45, 0, 0, 45, 0, 0], from: FROM, days: 7 },
    { name: 'Monday missed', minutesByDay: [0, 45, 0, 45, 0, 45, 0], from: new Date(2026, 9, 6), days: 6 },
  ])('keeps both modes in the remaining week with $name', ({ minutesByDay, from, days }) => {
    const mixed = season({
      skills: ['planche', 'frontlever'], birthYear: 1994, active: 'gym',
      steps: { planche: 'tuck', frontlever: 'fl-tuck' },
      prefs: { minutesByDay, goals: { strength: 3, physique: 5, skills: 3, power: 1, endurance: 1 } },
    }, days, { from })
    expect(mixed.days.some((d) => d.gym?.items.some((it) => GYM_EXERCISE_BY_ID[it.id].pattern === 'hinge'))).toBe(true)
    expect(exposuresOf(mixed.days, 'planche').length).toBeGreaterThanOrEqual(1)
  })

  // The default week: Sunday and Saturday an hour, Monday, Wednesday and Friday 45 minutes, a 48 h rule, the gym
  // active. Ten weeks; plan stability is read on the first five (each read re-plans twice).
  const FRONT_LEVER: { at: number; restDays: number; queued: boolean }[] = []
  let mixed: LoopOut
  let ctrl: LoopOut
  const run = () => {
    if (mixed) return
    mixed = season(teen(), 70, {
      stability: 35,
      observe: (state, at, plan) => {
        if (plan.skill?.skills[0] !== 'frontlever') return
        const view = skillView(state, 'frontlever')
        FRONT_LEVER.push({ at, restDays: readSignals(view, at).skillRestDays, queued: Boolean(buildPlan(view, at).queueRetest) })
      },
    })
    ctrl = season(control(), 70)
  }

  it('gives the planche every session a planche-only athlete gets on the same days, each with its kept dose, and keeps its steps on time', () => {
    run()
    if (CROSSES_A_CLOCK_CHANGE) expect(mixed.days).toHaveLength(70)
    expectExposures(mixed, ctrl)
    // Measured 0.95 (180 of 190 sets) of the control's key-hold working sets over weeks 2–10 — 0.89 until round 5b
    // built the weekend's hour as an hour, not the 45 minutes of the setup answer (the review's loop: 0.72); the
    // openers — 6 of 27 sessions — keep the kept dose, not the reach.
    expect(doseRatio(mixed, ctrl), 'key-hold sets against the planche alone').toBeGreaterThanOrEqual(0.85)
    // Measured: advanced tuck two days sooner, one-leg three days later than the planche alone.
    expectSteps(mixed, ctrl)
  })

  it('still moves the front lever on: its working target rises, and it is re-tested on this schedule', () => {
    run()
    const lever = mixed.days.flatMap((d) => d.skill.filter((s) => s.lineup[0]?.skill === 'frontlever').map((s) => s.parts.frontlever!))
    const first = lever[0]
    const later = lever.slice(1)
    const rose = later.some((p) => p.step !== first.step) || later.some((p) => (p.target ?? 0) > (first.target ?? 0))
    // Measured: 14 lever-led sessions in ten weeks, its target 5 s → 9 s, then the advanced tuck.
    expect(lever.length).toBeGreaterThanOrEqual(10)
    expect(rose, lever.map((p) => `${p.step}:${p.target}`).join(' ')).toBe(true)
    // The coach queued a re-test for it, with rest days behind it, and the session gave one.
    expect(FRONT_LEVER.some((x) => x.queued && x.restDays >= 1), JSON.stringify(FRONT_LEVER.slice(0, 6))).toBe(true)
    expect(lever.filter((p) => p.retest).length, 'lever sessions with a re-test').toBeGreaterThanOrEqual(1)
  })

  it('keeps the athlete’s order between the other skills wherever the rules allow (round seven)', () => {
    run()
    // Full parts — led, partnered or opened — of the second skill (the lever here) against the third.
    const full = (week: DayRun[], skill: SkillId) =>
      week.reduce((n, d) => n + d.skill.reduce((m, s) => m + s.lineup.filter((e) => e.skill === skill && (e.role === 'lead' || e.role === 'partner')).length, 0), 0)
    const behind = weeksOf(mixed).filter((week) => full(week, 'frontlever') < full(week, 'handstand'))
    expect(behind.length, 'weeks the second skill had fewer full parts than the third').toBeLessThanOrEqual(2) // measured 2 (3 before round seven)
  })

  it('keeps the handstand in the week', () => {
    run()
    // Measured: in 24 sessions over ten weeks, as a partner or balance practice.
    expect(mixed.days.filter((d) => d.skill.some((s) => (s.parts.handstand?.main ?? 0) > 0)).length).toBeGreaterThanOrEqual(15)
  })

  it('presses on push days while chest is under target, and the main lifts get heavier', () => {
    run()
    const push = mixed.days.filter((d) => d.gym?.focus === 'push')
    expect(push.length, 'push days').toBeGreaterThanOrEqual(4)
    for (const d of push) if (d.gym!.chestUnder) expect(d.gym!.chestPress, `${dayKey(d.at)}: ${d.gym!.items.map((i) => i.id).join(', ')}`).toBe(true)
    // The three lifts done most often with a load: the last working load above the first.
    const loads = new Map<string, number[]>()
    for (const d of mixed.days) for (const it of d.gym?.items ?? []) if (it.kg !== undefined && !GYM_EXERCISE_BY_ID[it.id]?.assisted) loads.set(it.id, [...(loads.get(it.id) ?? []), it.kg])
    const main = [...loads.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3)
    for (const [id, kg] of main) expect(kg[kg.length - 1], `${id}: ${kg.join(' → ')}`).toBeGreaterThan(kg[0])
    // Legs, measured: a lower-body day every other week (Monday is the week's only day the practice and the game
    // leave them fresh, and the front lever needs it the other weeks).
    expect(mixed.days.filter((d) => d.gym?.focus === 'lower').length).toBeGreaterThanOrEqual(4)
  })

  it('presses at the gym every week — lightly beside the planche — and that pressing moves no planche day (round 5b)', () => {
    run()
    // Measured (gym chest and upper-chest sets a week): 4, 3, 3, 3, 3, 2.5, 3, 2, 2, 2 — the review's loop pressed only
    // on the planche's opener day, and weeks 8–10 had none (4, 2.5, 2.5, 3, 3, 2.5, 2.5, 0, 0, 0). Those three weeks
    // press on the lever's Saturday, a light upper day; the skill side already gives 17–32 chest sets a week.
    expect(expectWeeklyPressing(mixed, 48), 'light pressing days').toBeGreaterThanOrEqual(1) // measured 3
  })

  it('does not move a later planche day when today is followed, and a saved opener leaves its gym day the gym day', () => {
    run()
    const moved = mixed.days.filter((d) => d.moved.length).map((d) => `${dayKey(d.at)} ${d.moved.join(',')}`)
    expect(moved).toEqual([])
    const openers = mixed.days.filter((d) => d.afterOpener)
    expect(openers.length).toBeGreaterThanOrEqual(2)
    for (const d of openers) {
      expect(d.afterOpener, dayKey(d.at)).toMatchObject({ kind: 'gym', focus: d.plan.gym!.focus })
    }
  })

  it('under a 72 h rule gives the planche its own days, not openers, and as many as alone', () => {
    const rule = { straightArmRestHours: 72 }
    const m = season(teen(rule), 28)
    const c = season(control(rule), 28)
    expectExposures(m, c)
    // Measured 0.95 (the review's loop: two 18-minute openers a week, 7–9 sets against 12–14).
    expect(doseRatio(m, c)).toBeGreaterThanOrEqual(0.88)
    expect(exposuresOf(m.days, 'planche').filter((e) => e.opener)).toEqual([])
    expectSteps(m, c)
    // Measured chest sets a week 2, 4, 7, 4 (the review's loop: 2, 0, 2, 0): four light days — a full-body day, the
    // lever's Wednesday twice as an upper day, a push day — none of them a hard pressing session.
    expect(expectWeeklyPressing(m, 72), 'light pressing days').toBeGreaterThanOrEqual(1) // measured 4
  })

  it('on three days a week, every one the planche’s, still gives the other skills a place', () => {
    const days = { minutesByDay: [45, 0, 45, 0, 45, 0, 0] }
    const m = season(teen(days), 28)
    const c = season(control(days), 28)
    expectExposures(m, c)
    // Measured 0.89: one day a week is a gym day the planche opens.
    expect(doseRatio(m, c)).toBeGreaterThanOrEqual(0.84)
    expectSteps(m, c)
    // The others ride along beside it: the handstand and the lever as short doses or partners.
    const others = (skill: SkillId) => m.days.filter((d) => d.skill.some((s) => (s.parts[skill]?.main ?? 0) > 0)).length
    expect(others('handstand')).toBeGreaterThanOrEqual(4)
    expect(others('frontlever')).toBeGreaterThanOrEqual(3)
    // Measured chest sets a week 4, 4, 4, 3: each week's Tuesday is the planche's gym day, pressing beside its own holds.
    expectWeeklyPressing(m, 48)
  })

  it('on three days a week, with the wall and the bar only at the gym, takes the handstand and the lever there (round six)', () => {
    // The athlete's own order — the planche, the handstand push-up, the front lever — at home on parallettes, with no
    // wall and no bar there. Before round six every calisthenics day was the planche alone at home: six weeks, nothing
    // for the lever or the handstand.
    const wallGym = { ...GYM_PLACE, equipment: [...GYM_PLACE.equipment, 'wall' as const] }
    const days = { minutesByDay: [0, 45, 0, 45, 0, 45, 0] }
    const away = { kit: ['floor', 'parallettes'] as EquipmentId[], active: 'home' as const }
    const m = season(teen(days, { ...away, skills: ['planche', 'handstand', 'frontlever'] }), 42, {}, wallGym)
    const c = season({ ...control(days), ...away }, 42, {}, wallGym)
    expectExposures(m, c)
    // Measured 0.90 (75 of 83 key-hold sets), as before round six: the visits cost the planche nothing.
    expect(doseRatio(m, c)).toBeGreaterThanOrEqual(0.84)
    expectSteps(m, c)
    // Measured: every week the handstand once (2–4 main sets) and the lever once or twice (2–6), each beside the planche
    // at the gym, the planche leading.
    for (const [w, week] of weeksOf(m).entries()) {
      for (const skill of ['handstand', 'frontlever'] as SkillId[]) {
        const runs = week.filter((d) => d.skill.some((s) => (s.parts[skill]?.main ?? 0) > 0))
        expect(runs.length, `week ${w + 1} ${skill}`).toBeGreaterThanOrEqual(1)
        for (const d of runs) expect(d.plan.skill?.placeId ?? (d.plan.gym ? GYM_PLACE.id : 'home'), `${dayKey(d.at)} ${skill}`).toBe(GYM_PLACE.id)
      }
    }
  })

  it('on 20-minute days gives the handstand its turns', () => {
    const days = { minutesByDay: [20, 20, 20, 20, 20, 20, 20] }
    const m = season(teen(days), 28)
    const c = season(control(days), 28)
    expectExposures(m, c)
    expect(doseRatio(m, c)).toBeGreaterThanOrEqual(0.95) // measured 1.12
    // Measured: 4 handstand-led days in four weeks (the review's loop: none; every off day went to the lever).
    expect(m.days.filter((d) => d.skill.some((s) => s.lineup[0]?.skill === 'handstand')).length).toBeGreaterThanOrEqual(3)
    expect(m.days.filter((d) => d.skill.some((s) => s.lineup[0]?.skill === 'frontlever')).length).toBeGreaterThanOrEqual(3)
  })

  it('with home as the active place plans gym days at the gym, and the lever where its bar is', () => {
    run()
    const m = season(teen({}, { active: 'home' }), 28)
    const ctrlDays = ctrl.days.slice(0, 28)
    expectExposures(m, ctrl, ctrlDays)
    // Measured 0.91 over weeks 2–4 (0.88 before round 5b's hour-long weekend days).
    expect(keySets(weeksOf(m).slice(1).flat(), 'planche') / keySets(weeksOf({ ...ctrl, days: ctrlDays }).slice(1).flat(), 'planche')).toBeGreaterThanOrEqual(0.84)
    for (const d of m.days.filter((x) => x.plan.gym)) {
      expect(d.plan.gym!.placeId, dayKey(d.at)).toBe(GYM_PLACE.id)
      expect(d.gym!.items.some((it) => it.kg !== undefined), `${dayKey(d.at)} ${d.gym!.items.map((it) => it.id).join(', ')}`).toBe(true)
    }
    // Measured: 5 lever-led sessions in four weeks (the review's loop: none in 28 days).
    expect(m.days.filter((d) => d.skill.some((s) => s.lineup[0]?.skill === 'frontlever')).length).toBeGreaterThanOrEqual(4)
  })
})

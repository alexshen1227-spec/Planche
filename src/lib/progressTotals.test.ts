import { describe, expect, it } from 'vitest'
import type { AppState, Session, SetLog } from '../types'
import type { GymSession } from './gym/types'
import { initialState } from './store'
import { defaultGym } from './gym/state'
import { gymBadges, weeklySummary } from './plan/weekly'
import { dayStage, trainedToday, trainingWeek } from './plan/screens'
import { recordedTrainingDay } from './plan/skillWeek'
import { asTodayBegan } from './plan/planner'
import { dayKey } from './time'
import { goalDaysInWeekOf } from './stats'
import { countsAsSkillHold, historyEntries, progressTotals, skillHoldSecOf, workingSkillSets } from './progressTotals'

/**
 * Review round four (M4): after one planche session and one gym session,
 * Progress read "Skill hold time 8s" for the week, "Time under tension 21s"
 * and "21s held" in History, and "Sessions 2 · Total sets 19" over a History
 * listing one session. Every figure now counts the same working sets.
 */

const NOW = Date.UTC(2026, 10, 18, 17) // a Wednesday: the whole history is in this week
const MIN = 60_000

function hold(exerciseId: string, value: number, section: SetLog['section'], i: number): SetLog {
  return { exerciseId, kind: 'hold', value, target: value, section, at: NOW + i * MIN }
}

/** The reviewer's planche day: warm-up holds, four short leans, a frog stand, core, a stretch. */
const plancheDay: Session = {
  id: 'planche-day',
  startedAt: NOW,
  endedAt: NOW + 40 * MIN,
  workoutName: 'Lean day',
  workoutKind: 'auto',
  stepId: 'lean',
  sets: [
    hold('wrist-rocks', 20, 'warmup', 0),
    hold('frog-stand', 5, 'warmup', 1),
    hold('planche-lean', 2.1, 'main', 2),
    hold('planche-lean', 2.1, 'main', 3),
    hold('planche-lean', 2.1, 'main', 4),
    hold('planche-lean', 2.1, 'main', 5),
    { exerciseId: 'pppu', kind: 'reps', value: 6, target: 6, section: 'strength', at: NOW + 6 * MIN },
    hold('scap-pushup-hold', 3.3, 'strength', 7),
    hold('hollow-hold', 15, 'core', 8),
    hold('shoulder-extension-stretch', 4.4, 'cooldown', 9),
  ],
  rpe: 7,
}

const gymDay: GymSession = {
  id: 'gym-day',
  locationId: 'home',
  startedAt: NOW + 3 * 60 * MIN,
  endedAt: NOW + 3 * 60 * MIN + 35 * MIN,
  name: 'Lower',
  exercises: [
    {
      exerciseId: 'goblet-squat',
      sets: [
        { kg: 8, reps: 10, warmup: true, at: NOW + 181 * MIN },
        { kg: 16, reps: 8, at: NOW + 183 * MIN },
        { kg: 16, reps: 8, at: NOW + 186 * MIN },
        { kg: 16, reps: 7, at: NOW + 189 * MIN },
      ],
    },
  ],
}

function athlete(): AppState {
  const base = initialState()
  return { ...base, onboarded: true, sessions: [plancheDay], gym: { ...defaultGym(['floor'], 'kg', NOW), sessions: [gymDay] } }
}

describe('Progress counts what it says (review round four, M4)', () => {
  it('counts skill hold time the way the week does, so the tile, the totals and History agree', () => {
    const state = athlete()
    const totals = progressTotals(state)
    // 4 × 2.1s of lean + 3.3s of strength hold; not the warm-up, core or stretch.
    expect(totals.skillHoldSec).toBe(12)
    expect(totals.skillHoldSec).toBe(Math.round(weeklySummary(state, NOW + 4 * 60 * MIN).holdSec))
    expect(skillHoldSecOf(plancheDay.sets)).toBe(totals.skillHoldSec)
    expect(countsAsSkillHold(hold('shoulder-extension-stretch', 4.4, 'cooldown', 0))).toBe(false)
    expect(countsAsSkillHold(hold('frog-stand', 5, 'warmup', 0))).toBe(false)
  })

  it('counts working sets on both sides, as the week counts gym sets', () => {
    const state = athlete()
    const totals = progressTotals(state)
    expect(workingSkillSets(plancheDay)).toBe(7)
    expect(totals.skillSets).toBe(7)
    expect(totals.gymSets).toBe(3)
    expect(totals.gymSets).toBe(weeklySummary(state, NOW + 4 * 60 * MIN).gymSets)
    expect(totals.sets).toBe(10)
    expect(totals).toMatchObject({ skillSessions: 1, gymSessions: 1, sessions: 2 })
  })

  it('lists every session it counts: the gym session is in History, newest first', () => {
    const state = athlete()
    const entries = historyEntries(state.sessions, state.gym!.sessions)
    expect(entries.map((entry) => `${entry.kind}:${entry.id}`)).toEqual(['gym:gym-day', 'skill:planche-day'])
    expect(entries.length).toBe(progressTotals(state).sessions)
  })

  it('credits the new week when sets in a saved workout span Sunday and Monday', () => {
    const sunday = new Date(2025, 10, 2, 18).getTime(), monday = new Date(2025, 10, 3, 17).getTime()
    const workout: GymSession = { ...gymDay, startedAt: sunday, endedAt: monday + 12 * MIN,
      exercises: [{ exerciseId: 'goblet-squat', sets: [
        { at: sunday + MIN, reps: 6, kg: 14 }, { at: monday, reps: 4, kg: 8, warmup: true },
        { at: monday + MIN, reps: 10, kg: 16 }, { at: monday + 10 * MIN, reps: 8, kg: 16 },
      ] }] }
    const state = athlete()
    state.sessions = []
    state.gym!.sessions = [workout]
    expect(trainingWeek(state, sunday + 2 * MIN)).toMatchObject({ days: 1, gymSessions: 1, gymSets: 1 })
    const beforeLast = monday + 5 * MIN
    expect(trainingWeek(state, beforeLast)).toMatchObject({ days: 1, gymSessions: 1, gymSets: 1 })
    expect(weeklySummary(state, beforeLast)).toMatchObject({ gymSessions: 1, gymSets: 1 })
    expect(trainedToday(state, beforeLast)).toEqual({ gym: true, skill: false })
    expect(dayStage(state, { kind: 'gym' }, beforeLast, { openerDay: false, ended: false })).toBe('done')
    const beforeToday = asTodayBegan(state, beforeLast).gym!.sessions
    expect(beforeToday[0].exercises[0].sets.map((set) => set.reps)).toEqual([6])
    expect(beforeToday[0].endedAt).toBe(sunday + MIN)
    expect(recordedTrainingDay(state, workout.endedAt).visits).toMatchObject([{ id: workout.id, at: monday, sets: 2 }])
    const currentWeek = trainingWeek(state, workout.endedAt)
    expect([...currentWeek.kinds]).toEqual([[dayKey(monday), 'gym']])
    expect(currentWeek.gymSets).toBe(2)
    expect(progressTotals(state)).toMatchObject({ gymSessions: 1, gymSets: 3 })
    expect(gymBadges(state).find((badge) => badge.id === 'gym-step')?.at).toBe(workout.endedAt)
  })

  it('counts a skill visit on the date of its first working set and only shows sets already performed there', () => {
    const sunday = new Date(2026, 10, 29, 23, 55).getTime(), monday = new Date(2026, 10, 30, 0, 2).getTime()
    const session: Session = { ...plancheDay, startedAt: sunday, endedAt: monday + 65 * MIN, placeId: 'home', sets: [
      { ...plancheDay.sets[0], at: sunday }, { ...plancheDay.sets[2], at: monday, value: 0, placeId: 'gym' },
      { ...plancheDay.sets[2], at: monday + MIN, value: 4, placeId: 'gym' },
      { ...plancheDay.sets[2], at: monday + 60 * MIN, value: 6, placeId: 'gym' },
    ] }
    const state = athlete()
    state.gym!.sessions = []
    state.gym!.locations.push({ ...state.gym!.locations[0], id: 'gym', name: 'Club' })
    state.sessions = [session]
    expect(trainedToday(state, sunday + MIN)).toBe(false)
    expect(trainedToday(state, monday)).toBe(false)
    const now = monday + 2 * MIN
    expect(trainedToday(state, now)).toEqual({ skill: true, gym: false })
    expect(weeklySummary(state, now)).toMatchObject({ skillSessions: 1, holdSec: 4 })
    expect(recordedTrainingDay(state, now).visits).toMatchObject([{ sets: 1, places: ['Club'] }])
    expect(goalDaysInWeekOf(state, sunday, now).size).toBe(0)
    state.sessions = [{ ...session, workoutKind: 'micro' }]
    expect(trainedToday(state, now)).toBe(false)
    expect(goalDaysInWeekOf(state, now, now).size).toBe(0)
    expect(weeklySummary(state, now)).toMatchObject({ skillSessions: 1, holdSec: 4 })
    state.sessions = [{ ...session, sets: [], completion: undefined }]
    expect(trainedToday(state, sunday + MIN)).toEqual({ skill: true, gym: false })
    expect(trainedToday(state, now)).toBe(false)
    state.sessions = [{ ...session, sets: [], completion: 'partial' }]
    expect(trainedToday(state, sunday + MIN)).toBe(false)
  })
})

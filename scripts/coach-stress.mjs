// Run four 12-week disruptions against the real planner, workout builders and history reducer.
// npm run test:stress
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom', logLevel: 'error' })
const originalNow = Date.now
try {
  const load = (path) => server.ssrLoadModule('/src/' + path)
  const { makeAthlete, runLoop } = await load('lib/plan/wholeAthleteLoop.ts')
  const { reducer } = await load('lib/store')
  const { canDoHere } = await load('lib/gym/availability.ts')
  const { sportBetween } = await load('lib/plan/sport.ts')
  const { addDays, dayKey } = await load('lib/time.ts')
  const { GYM_EXERCISE_BY_ID } = await load('data/gym/exercises.ts')
  const { EXERCISE_BY_ID } = await load('data/exercises.ts')
  const { ownsKit } = await load('data/skills/index.ts')
  const start = new Date(2027, 0, 4, 15) // A Monday. The 84 days cross the spring clock change.
  const date = (day) => addDays(+start, day)
  const goals = { strength: 4, physique: 3, skills: 0, power: 0, endurance: 0 }
  const homeKit = ['floor', 'wall', 'band']
  let now = +start
  Date.now = () => now
  function athlete(prefs = {}, profile = {}) {
    now = +start
    return makeAthlete({ skills: [], birthYear: 2011, active: 'gym', kit: homeKit, ...profile, prefs: {
      goals, minutesByDay: [0, 55, 0, 45, 0, 55, 0], placeByDay: Array(7).fill('gym'), gymWeekdays: [1, 3, 5],
      musclesPriority: [], focusByDay: [null, 'push', null, 'lower', null, 'pull', null], ...prefs,
    } })
  }
  const gymAction = (state, op) => reducer(state, { type: 'GYM', op })
  const sets = (day) => day.gym?.items.reduce((sum, item) => sum + item.sets, 0) ?? 0
  const hasPattern = (day, patterns) => day.gym?.items.some((item) => patterns.includes(GYM_EXERCISE_BY_ID[item.id].pattern)) ?? false
  const legWork = (day) => hasPattern(day, ['squat', 'lunge', 'hinge', 'knee-extension', 'knee-flexion', 'calf'])
  const strict = (day) => day.gym?.items.find((item) => item.id === 'pull-up')
  function simulate(state, options = {}) {
    const out = runLoop(state, { from: start, days: 84, hour: 15, truthStart: {}, setClock: (at) => { now = at }, ...options })
    assert.equal(out.days.length, 84)
    const gym = out.state.gym
    const visits = new Map(gym.sessions.map((visit) => [visit.startedAt, visit]))
    for (const day of out.days.filter((day) => day.gym)) {
      const actual = visits.get(day.gym.at)
      assert.ok(actual, `Missing saved workout on ${dayKey(day.at)}`)
      assert.equal(actual.locationId, day.plan.gym.placeId)
      assert.ok(sets(day) > 0 && day.gym.estimatedMin <= day.plan.gym.minutes, `Workout does not fit on ${dayKey(day.at)}`)
      const location = gym.locations.find((p) => p.id === actual.locationId)
      for (const row of actual.exercises) {
        assert.ok(canDoHere(row.exerciseId, location), `${row.exerciseId} requires unavailable equipment at ${location.name}`)
        assert.ok(row.sets.some((s) => !s.warmup && s.reps > 0))
        if (row.sets.some((s) => s.kg > 0)) assert.ok(row.repRange[0] >= 6, 'Loaded teen prescription below the youth rep floor')
      }
    }
    return out
  }

  const reviews = [
    ['Nine missed calendar days', () => {
      const out = simulate(athlete(), { beforeDay: (_, day) => day >= 27 && day < 36 ? { skip: true } : undefined })
      const gap = out.days.slice(27, 36)
      assert.equal(gap.length, 9)
      assert.equal(gap.filter((day) => day.plan.gym).length, 4)
      assert.ok(gap.every((day) => !day.gym && !day.skill.length))
      assert.ok(out.state.gym.sessions.every((s) => s.startedAt < date(27) || s.startedAt >= date(36)))
      const previous = out.days.slice(0, 27).filter((day) => day.gym).at(-1)
      const back = out.days.slice(36).filter((day) => day.gym)
      assert.ok(back[0].plan.gym.volumeFactor <= 1 && sets(back[0]) <= sets(previous), 'The first visit tried to make up missed sets')
      assert.equal(out.state.gym.sessions.length, 32)
      assert.ok(back.slice(0, 3).every((day) => !day.gym.notes.some((note) => note.startsWith('Catch-up for'))))
      assert.ok(sets(back.at(-1)) > sets(back[0]), 'The return dose never rebuilt')
      return `4 planned visits missed, ${sets(previous)} sets before the break, ${sets(back[0])} on return, ${sets(back.at(-1))} on the final visit.`
    }],
    ['Two weeks without gym access', () => {
      const mixed = athlete({ goals: { ...goals, skills: 4 }, shortSkillOpeners: true }, {
        skills: ['frontlever', 'handstand'], steps: { frontlever: 'fl-hang', handstand: 'hs-wall' },
      })
      const out = simulate(mixed, { beforeDay: (state, day) => {
        if (day !== 28 && day !== 42) return
        const id = day === 28 ? 'home' : 'gym'
        const changed = gymAction(state, { op: 'setActiveLocation', id })
        return { state: gymAction(changed, { op: 'setPrefs', prefs: { ...changed.gym.prefs, placeByDay: Array(7).fill(id) } }) }
      } })
      const home = out.days.slice(28, 42).filter((day) => day.gym)
      assert.equal(home.length, 6)
      assert.ok(home.every((day) => day.plan.gym.placeId === 'home'))
      const bandPulls = home.filter((day) => day.gym.focus === 'pull')
      assert.equal(bandPulls.length, 2)
      assert.ok(bandPulls.every((day) => hasPattern(day, ['horizontal-pull']) &&
        day.gym.notes.some((note) => note.startsWith('No pull-up or pulldown today'))))
      const wallDays = home.filter((day) => day.skill.some((s) => s.parts.handstand?.main > 0))
      assert.ok(wallDays.length >= 2, 'The available handstand skill lost both home practice weeks')
      const homeSkills = out.state.sessions.filter((s) => s.startedAt >= date(28) && s.startedAt < date(42))
      for (const session of homeSkills) for (const set of session.sets) {
        const needs = EXERCISE_BY_ID[set.exerciseId]?.requires ?? []
        assert.ok(needs.every((id) => ownsKit(homeKit, id)), `Home skill required missing kit: ${set.exerciseId}`)
      }
      assert.ok(home.every((day) => day.skill.every((s) => !s.parts.frontlever?.main)), 'Front lever was prescribed without a bar or rings')
      const back = out.days.slice(42, 49).filter((day) => day.gym)
      assert.equal(back.length, 3)
      assert.ok(back.every((day) => day.plan.gym.placeId === 'gym'))
      assert.ok(back.some((day) => hasPattern(day, ['vertical-pull'])) && back.some((day) => day.skill.some((s) => s.parts.frontlever?.main > 0)))
      return `${home.length} home workouts and ${wallDays.length} wall-handstand visits. Front lever and vertical pulling returned in the first week back.`
    }],
    ['Strict pull-ups stall and recover', () => {
      const state = athlete({ pullupStartingSet: { reps: 6, at: date(-1) }, focusByDay: [null, 'pull', null, 'lower', null, 'pull', null] })
      const out = simulate(state, { bodyweightSet: (id, day, asked) => {
        if (id !== 'pull-up') return
        const capacity = day < 14 ? 5 : day < 56 ? 3 : day < 70 ? 5 : 8
        return { reps: Math.min(asked, capacity), rpe: day >= 14 && day < 56 && asked >= capacity ? 9 : 7 }
      } })
      const pullDays = out.days.filter((day) => day.gym?.focus === 'pull')
      const early = pullDays.filter((day) => day.at < date(14))
      assert.ok(early.length >= 4 && early.every(strict))
      const total = (item) => item.reps.reduce((a, b) => a + b, 0)
      assert.ok(total(strict(early.at(-1))) > total(strict(early[0])), 'The initial set build-up was mistaken for a stall')
      const missed = strict(out.days[14])
      assert.ok(missed && missed.reps.every((reps) => reps < missed.target[0]))
      const next = strict(out.days[18])
      assert.ok(next && next.target[0] < missed.target[0] && next.targetRpe <= 8, 'The next visit repeated an unreachable dose')
      let substitutes = 0, consecutive = 0
      for (const day of pullDays) {
        assert.ok(hasPattern(day, ['vertical-pull']) && hasPattern(day, ['horizontal-pull']), 'The Pull split lost one of its main patterns')
        if (strict(day)) { consecutive = 0; continue }
        assert.ok(day.gym.notes.some((n) => n.startsWith('Pull-up has not beaten its best')), 'The substitution lacked a reason')
        substitutes++
        assert.ok(++consecutive <= 2, 'The coach kept substituting without rechecking the strict movement')
      }
      assert.ok(substitutes >= 2, 'The real plateau produced no variation')
      const final = pullDays.slice(-4)
      assert.ok(final.every(strict) && strict(final.at(-1)).reps.every((reps) => reps >= 6), 'Strict work did not resume after capacity returned')
      return `Initial practice grew from ${total(strict(early[0]))} to ${total(strict(early.at(-1)))} total reps. ${substitutes} variation visits, at most two consecutively. Final strict set reached ${Math.max(...strict(final.at(-1)).reps)} reps.`
    }],
    ['Basketball moves onto Lower day', () => {
      const game = { weekday: 6, kind: 'game', minutes: 80, rpe: 8, legs: true, hour: 12 }
      const state = athlete({ sportSchedule: [game], focusByDay: [null, 'push', null, 'lower', null, null, null] })
      const out = simulate(state, { beforeDay: (s, day) => day === 28 ? { state: gymAction(s, { op: 'changeSportDate', change: {
        day: dayKey(date(33)), slot: game, status: 'moved', start: dayKey(date(30)) + 'T10:00',
      } }) } : undefined })
      const weekStart = new Date(date(28)).setHours(0, 0, 0, 0)
      const events = sportBetween(out.state.gym, weekStart, addDays(weekStart, 7))
      assert.deepEqual(events.map((e) => dayKey(e.at)), [dayKey(date(30))], 'The original Saturday also counted')
      assert.ok(legWork(out.days[23]) && !legWork(out.days[25]))
      assert.ok(out.days[30].gym && !legWork(out.days[30]) && out.days[30].plan.gym.volumeFactor < 1)
      assert.ok(out.days[30].plan.reasons.some((r) => /rescheduled game is today/i.test(r)))
      assert.ok(legWork(out.days[32]) && out.days[32].at - events[0].at >= 48 * 3_600_000, 'Lower never used the recovered Friday')
      assert.ok(legWork(out.days[37]) && !legWork(out.days[39]), 'The normal Wednesday Lower and pre-game Friday failed to return')
      assert.ok(out.days[25].plan.reasons.every((reason) => !reason.includes('gym trains no legs this week')), 'Friday erased completed Wednesday leg work')
      return 'Wednesday protected, Lower moved to Friday 53 hours after tip-off, regular Wednesday Lower resumed the following week.'
    }],
  ]
  for (const [name, review] of reviews) {
    try {
      console.log(`PASS  ${name} — ${review()}`)
    } catch (error) {
      process.exitCode = 1
      console.error(`FAIL  ${name}\n`, error)
    }
  }
} finally {
  Date.now = originalNow
  await server.close()
}

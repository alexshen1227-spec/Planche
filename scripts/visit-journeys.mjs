// npm run test:visits, or npm run test:visits -- --verbose to see the generated exercise lists.
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' })
const systemNow = Date.now
try {
  const load = (path) => server.ssrLoadModule('/src/' + path)
  const { makeAthlete } = await load('lib/plan/wholeAthleteLoop')
  const { gymToday, AFTER_OPENER_WARM_UP_MIN } = await load('lib/plan/planner')
  const { steerInput, calisthenicsRequest } = await load('lib/plan/screens')
  const { finalizeWorkoutWithPlan } = await load('data/workouts')
  const { EXERCISE_BY_ID } = await load('data/exercises')
  const { ownsKit } = await load('data/skills/index')
  const { sessionFromWorkout } = await load('lib/skillLoop')
  const { applySession } = await load('lib/engine')
  const { GYM_EXERCISE_BY_ID: exercises } = await load('data/gym/exercises')
  const { buildGymSession } = await load('lib/gym/builder')
  const { bodyweightCapacity } = await load('lib/gym/bodyweight')
  const { canDoHere, visitLocation } = await load('lib/gym/availability')
  const { draftItemFromPlan, sessionFromDraft, resumePartial, adaptOpenDraft, conservative } = await load('lib/gym/draft')
  const { adjustVisit, remainingSeconds } = await load('lib/gym/visitAdjustment')
  const { restAfterSet } = await load('lib/gym/pairedSets')
  const { setsPerMuscle } = await load('lib/plan/load')
  const { sanitizeGymReport } = await load('lib/gym/state')
  const { reducer } = await load('lib/store')
  const { addDays } = await load('lib/time')
  const at = new Date(2027, 0, 11, 16).getTime()
  let clock = at
  Date.now = () => clock
  const focuses = ['push', 'pull', 'lower', 'upper', 'full', 'athletic']
  const visits = [
    { kind: 'first', name: 'First visit at a stocked gym', minutes: 40 },
    { kind: 'home', name: 'Twenty-five minutes with dumbbells and floor', minutes: 25 },
    { kind: 'skill', name: 'Skills and lifting before the ride home', minutes: 55 },
    { kind: 'bus', name: 'Eleven minutes left after the first set', minutes: 50 },
    { kind: 'queue', name: 'A station goes out of service during the visit', minutes: 45 },
    { kind: 'warmup', name: 'Interrupted immediately after a warm-up', minutes: 35 },
    { kind: 'light', name: 'Tired on return to a half-finished workout', minutes: 45 },
  ]
  const goals = { strength: 4, physique: 4, power: 0, endurance: 0, skills: 0 }
  const counts = { visits: 0, plans: 0, refusals: 0, skills: 0, adjustments: 0, stationReturns: 0, partials: 0, sets: 0 }
  const save = (state, draft, endedAt) => reducer(state, { type: 'GYM', op: {
    op: 'saveSession', session: sessionFromDraft(draft, endedAt), resumeFrom: draft.resumeFrom,
  } })
  const allSets = (log) => log.exercises.flatMap((r) => r.sets.map((s) => [r.exerciseId, s.reps, s.at, s.kg, s.warmup, s.rpe]))
  const pending = (items) => items.flatMap((i) => i.sets.filter((s) => !s.done).map((s) => [i.exerciseId, s.reps, s.load, Boolean(s.warmup)]))
  const roundTrip = (state) => {
    const { gym, losses } = sanitizeGymReport(JSON.parse(JSON.stringify(state.gym)))
    assert.deepEqual(losses, [])
    return { ...state, gym }
  }
  function finishSet(item, set, stamp) {
    set.done = true
    set.at = stamp
    set.rpe = Math.min(item.plan.targetRpe, 7)
    if (exercises[item.exerciseId].load !== 'bodyweight') set.load ??= 12.5
  }
  function crossCheckCoverage(focus, items) {
    const patterns = new Set(items.map((x) => exercises[x.exerciseId].pattern))
    const expected = {
      push: [['horizontal-press', 'incline-press', 'dip'], ['vertical-press'], ['triceps']],
      pull: [['horizontal-pull'], ['vertical-pull'], ['biceps']],
      lower: [['squat', 'lunge'], ['hinge']],
      upper: [['horizontal-press', 'incline-press'], ['vertical-pull'], ['horizontal-pull']],
      full: [['squat', 'lunge', 'hinge'], ['horizontal-press', 'incline-press'], ['vertical-pull'], ['horizontal-pull']],
      athletic: [['drill', 'jump', 'sprint', 'throw']],
    }
    for (const group of expected[focus]) assert.ok(group.some((p) => patterns.has(p)), 'Missing ' + group.join('/') + ' from ' + [...patterns].join(', '))
  }
  function seedPreviousVisits(state, place) {
    for (const days of [12, 8, 4]) {
      const when = addDays(at, -days)
      const exercises = ['db-row', 'goblet-squat'].map((exerciseId) => ({ exerciseId, repRange: [8, 12], targetRpe: 7,
        sets: [1, 2].map((i) => ({ reps: 8, kg: 12.5, unit: 'kg', rpe: 7, at: when + i * 90_000 })) }))
      state = reducer(state, { type: 'GYM', op: { op: 'saveSession', session: { id: 'previous-' + days,
        locationId: place.id, name: 'Earlier lift', startedAt: when, endedAt: when + 600_000, completion: 'full', exercises } } })
    }
    return state
  }

  function journey(focus, visit) {
    const { kind, minutes } = visit
    const hybrid = kind === 'skill'
    let state = makeAthlete({ skills: hybrid ? ['frontlever', 'handstand'] : [], steps: { frontlever: 'fl-hang', handstand: 'hs-wall' },
      birthYear: kind === 'home' ? undefined : 2011, kit: ['floor', 'wall'], active: 'gym', prefs: {
        goals: { ...goals, skills: hybrid ? 4 : 0 }, gymWeekdays: [1, 3, 5], musclesPriority: [], shortSkillOpeners: true,
        minutesByDay: [0, minutes, 0, 40, 0, 45, 0], placeByDay: Array(7).fill('gym'),
        focusByDay: [null, focus, null, null, null, null, null],
      } })
    let place = state.gym.locations.find((p) => p.id === 'gym')
    if (kind === 'home') {
      place = { ...place, equipment: ['dumbbells', 'floor'] }
      state.gym = { ...state.gym, locations: state.gym.locations.map((p) => p.id === place.id ? place : p) }
    }
    if (['bus', 'queue', 'light'].includes(kind)) state = seedPreviousVisits(state, place)
    const coach = gymToday(state, { now: at, minutes, focus, location: place })
    const youth = conservative(state.profile, at)
    const skillMinutes = coach.opener?.minutes ?? 0
    if (coach.opener) {
      const req = calisthenicsRequest(state, coach.opener)
      const { workout, lineup } = finalizeWorkoutWithPlan(state, req, undefined, at)
      assert.ok(workout.minutes <= skillMinutes, 'Opener exceeds its share of the visit')
      for (const block of workout.blocks) {
        const needed = EXERCISE_BY_ID[block.exerciseId].requires ?? []
        assert.ok(needed.every((id) => ownsKit(req.kit, id)), 'Opener lacks kit for ' + block.exerciseId)
      }
      const session = sessionFromWorkout(state, workout, lineup, at, 'opener', () => 15)
      state = applySession(state, session).next
      assert.ok(state.sessions.some((s) => s.id === session.id && s.sets.length))
      counts.skills++
    }
    const capacity = bodyweightCapacity(state, at + skillMinutes * 60_000)
    const options = { location: place, focus, capacity, youth, sessions: state.gym.sessions, ratings: state.gym.ratings, goals: state.gym.prefs.goals }
    const warmUpMin = coach.opener ? AFTER_OPENER_WARM_UP_MIN : undefined
    const built = buildGymSession({ ...options, minutes: minutes - skillMinutes, warmUpMin, musclesOff: coach.musclesOff,
      avoidJoints: coach.avoidJoints, volumeFactor: coach.volumeFactor, ...steerInput(coach, []), now: at + skillMinutes * 60_000 })
    assert.ok(built.estimatedMin + skillMinutes <= minutes)
    if (!built.items.length) {
      assert.ok(built.notes.length, 'Unbuildable focus without an explanation')
      counts.refusals++
      return 'declined'
    }
    counts.plans++
    if (kind === 'first') crossCheckCoverage(focus, built.items)
    if (kind === 'home' && focus === 'upper') {
      const patterns = built.items.map((it) => exercises[it.exerciseId].pattern)
      assert.ok(patterns.includes('horizontal-pull'))
      assert.ok(patterns.includes('vertical-press'), 'A second horizontal press displaced the available overhead press')
    }
    for (const row of built.items) {
      assert.ok(canDoHere(row.exerciseId, place), 'Missing kit for ' + row.exerciseId)
      assert.ok(!youth || !exercises[row.exerciseId].technical, 'Youth received a technical exercise')
    }
    const startedAt = at + skillMinutes * 60_000
    let open = { id: 'current', name: built.name, locationId: place.id, startedAt, goals: options.goals,
      avoidJoints: coach.avoidJoints, musclesOff: coach.musclesOff, volumeFactor: coach.volumeFactor, warmUpMin,
      items: built.items.map((row) => draftItemFromPlan(row, place, state.gym.sessions)) }
    if (open.items.every((i) => !i.pairedWith)) {
      const seconds = remainingSeconds(open, startedAt)
      assert.ok(seconds <= (minutes - skillMinutes + 1) * 60, 'The player needs ' + Math.ceil(seconds / 60) + ' minutes for the planned ' + (minutes - skillMinutes))
    }
    const first = open.items[0]
    if (kind === 'warmup') first.sets.unshift({ reps: 6, warmup: true, done: false })
    clock = startedAt + 7 * 60_000
    finishSet(first, first.sets[0], clock)
    open.rest = restAfterSet(open, 0, 0, clock)
    const performed = allSets(sessionFromDraft(open, clock))
    let oldStations = []
    if (kind === 'bus' || kind === 'queue') {
      const blocker = open.items.flatMap((it) => exercises[it.exerciseId].needs).find((g) => !g.includes('floor') && g.some((id) => place.equipment.includes(id)))
      const blocked = kind === 'queue' ? (blocker ?? ['dumbbells']) : []
      const window = kind === 'bus' ? 11 : 28
      const changed = adjustVisit(open, options, blocked, window, clock)
      assert.ok(changed.seconds <= window * 60)
      assert.deepEqual(allSets(sessionFromDraft(changed.draft, clock)), performed)
      const remainingPlace = visitLocation(place, blocked)
      assert.ok(changed.draft.items.every((i) => i.sets.every((s) => s.done) || canDoHere(i.exerciseId, remainingPlace)))
      oldStations = changed.changes.filter((c) => c.to || c.held).map((c) => c.from)
      open = changed.draft
      counts.adjustments++
    }
    if (open.items.some((it) => it.sets.some((s) => !s.done))) {
      state = roundTrip(save(state, open, clock + 1000))
      const partial = state.gym.sessions.find((s) => s.id === open.id)
      assert.equal(partial.completion, 'partial')
      assert.deepEqual(allSets(partial), performed)
      if (kind === 'warmup') assert.deepEqual(Object.values(setsPerMuscle([], [partial], at, clock + 2000)).filter((n) => n > 0), [])
      const originalRemaining = pending(open.items)
      const rest = open.rest
      open = resumePartial(partial, [], place, clock + 2000)
      assert.ok(open)
      assert.deepEqual(pending(open.items), originalRemaining)
      if (rest?.until > clock + 2000) assert.equal(open.rest?.until, rest.until, 'Resuming discarded the unexpired rest clock')
      if (kind === 'queue' && oldStations.length) {
        const free = adjustVisit(open, { ...options, sessions: state.gym.sessions }, [], undefined, clock + 2000)
        assert.ok(free.draft.items.some((i) => oldStations.includes(i.exerciseId) && i.sets.some((s) => !s.done)),
          'The station reopened, but every original movement stayed unavailable')
        open = free.draft
        counts.stationReturns++
      }
      if (kind === 'light') {
        const original = remainingSeconds(open, clock, partial)
        open = adaptOpenDraft(open, [], true, place)
        assert.ok(remainingSeconds(open, clock, partial) <= original)
        assert.ok(open.items.every((i) => i.plan.targetRpe <= 7))
      }
      counts.partials++
    }
    for (const item of open.items) for (const set of item.sets) if (!set.done) {
      clock += 90_000
      finishSet(item, set, clock)
    }
    const segment = allSets(sessionFromDraft(open, clock + 1000))
    const expectedLog = open.resumeFrom === undefined ? segment : [...performed, ...segment]
    state = roundTrip(save(state, open, clock + 1000))
    const session = state.gym.sessions.find((s) => s.id === open.id)
    assert.equal(state.gym.sessions.filter((s) => s.id === open.id).length, 1)
    assert.equal(session.completion, 'full')
    assert.equal(session.remaining, undefined)
    const logged = allSets(session)
    assert.deepEqual(logged.sort((a, b) => a[2] - b[2]), expectedLog.sort((a, b) => a[2] - b[2]))
    counts.sets += logged.filter((s) => !s[4]).length
    return built.items.map((i) => i.exerciseId).join(', ')
  }

  for (const visit of visits) for (const focus of focuses) {
    clock = at
    counts.visits++
    try {
      const plan = journey(focus, visit)
      if (process.argv.includes('--verbose')) console.log(visit.kind + '/' + focus + '  ' + plan)
    } catch (error) {
      process.exitCode = 1
      console.error(visit.name + ' / ' + focus + ': ' + error.stack)
    }
  }
  // The easier band set stays a finisher even when the last strict set was in the saved segment.
  const garage = { id: 'garage', name: 'Garage', unit: 'kg', updatedAt: at, equipment: ['floor', 'dumbbells', 'incline-bench', 'pullup-bar', 'band'] }
  const pull = buildGymSession({ location: garage, focus: 'pull', minutes: 45, sessions: [], goals,
    capacity: { base: { pullups: 3, pushups: 15 }, practiced: new Map(), reportedPullups: 3 }, now: at })
  const practice = { name: pull.name, id: 'practice', locationId: garage.id, startedAt: at,
    items: pull.items.map((i) => draftItemFromPlan(i, garage, [])) }
  const strict = practice.items.find((it) => it.exerciseId === 'pull-up')
  assert.equal(practice.items.find((it) => it.exerciseId === 'band-assisted-pull-up')?.finisherOf, 'pull-up')
  strict.sets.forEach((s, i) => finishSet(strict, s, at + (i + 1) * 120_000))
  const athlete = makeAthlete({ skills: [] })
  athlete.gym.locations.push(garage)
  const saved = roundTrip(save(athlete, practice, at + 15 * 60_000)).gym.sessions[0]
  const resumed = resumePartial(saved, [], garage, at + 16 * 60_000)
  assert.ok(!resumed.items.some((it) => it.exerciseId === 'pull-up'))
  assert.equal(resumed.items.find((it) => it.exerciseId === 'band-assisted-pull-up')?.finisherOf, 'pull-up')
  console.log(JSON.stringify(counts))
  assert.ok(counts.skills > 0 && counts.adjustments >= 10 && counts.partials >= 36 && counts.stationReturns > 0)
} finally {
  Date.now = systemNow
  await server.close()
}

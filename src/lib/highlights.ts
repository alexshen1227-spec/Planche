import type { AppState, SetLog, SkillId, StepId } from '../types'
import { ALL_STEPS, STEP_BY_ID } from '../data/progressions'
import { skillOfExercise } from '../data/skills'
import { progressionCredit, requiresFlightConfirmation } from './progression'
import { isAssisted } from './records'
import { verifiedReps } from './repLadder'
import { maintainClipPins, setPinned, notifyClipLibrary, type ClipMeta } from './clips'

/**
 * Clips worth keeping past the 30-day window.
 *
 * Footage is deleted after a month to keep storage bounded, which quietly
 * took the most valuable clips with it: the first time a position was
 * filmed, the first confirmed free hold after assisted practice, and the
 * best verified hold of that step.
 */
export interface MilestoneClip {
  stepId: StepId
  kind: 'first' | 'first-free' | 'best'
  clipKey: string
  /** Logged seconds for the first clip; verified (credited) seconds for the best. */
  value: number
  at: number
}

export function milestoneClips(state: Pick<AppState, 'sessions'>, available?: ReadonlyMap<string, Pick<ClipMeta, 'exerciseId'>>): MilestoneClip[] {
  const out: MilestoneClip[] = []
  const recorded = new Map<string, SetLog[]>()
  for (const session of state.sessions) for (const set of session.sets) {
    const key = set.clipKey ?? set.form?.clipKey
    // The prescribed band straddle is logged under its own movement in the strength block.
    // It is the same shape with assistance. A generic band front lever does not specify a shape.
    const bandStraddle = set.exerciseId === 'band-straddle-planche'
    if (!key || (available && available.get(key)?.exerciseId !== set.exerciseId) || set.kind !== 'hold' ||
        (set.section !== 'main' && !(bandStraddle && set.section === 'strength')) ||
        session.workoutName === 'Quick Log' || session.workoutKind === 'micro' || set.repaired?.length || !(set.value > 0)) continue
    const keyExercise = bandStraddle ? 'straddle-planche' : set.exerciseId
    const group = recorded.get(keyExercise) ?? []
    group.push(set.clipKey ? set : { ...set, clipKey: key })
    recorded.set(keyExercise, group)
  }
  for (const step of ALL_STEPS) {
    const filmed = recorded.get(step.keyExerciseId)
    if (!filmed?.length) continue
    filmed.sort((a, b) => a.at - b.at)
    // A review or frame marks establish usable footage even when the athlete
    // skipped camera analysis. A later camera reading cannot displace it.
    const supported = (set: SetLog) => set.exerciseId !== step.keyExerciseId || isAssisted(set)
    const first = filmed.find((set) => supported(set) || set.form?.confirmed || set.timing?.method === 'video' ||
      (set.form?.auto && !set.form.auto.malformed)) ?? filmed[0]
    out.push({ stepId: step.id, kind: 'first', clipKey: first.clipKey!, value: first.value, at: first.at })
    // Keep the first free flight after assisted training, even after the athlete beats it.
    const confirmedFree = requiresFlightConfirmation(step.keyExerciseId)
      ? filmed.find((set) => !supported(set) && set.form?.confirmed && set.form.flightConfirmed)
      : undefined
    const firstFree = confirmedFree && filmed.some((set) => set.at < confirmedFree.at && supported(set)) ? confirmedFree : undefined
    if (firstFree && firstFree.clipKey !== first.clipKey) {
      out.push({ stepId: step.id, kind: 'first-free', clipKey: firstFree.clipKey!, value: firstFree.value, at: firstFree.at })
    }
    let best: { set: SetLog; credit: number } | null = null
    for (const set of filmed) {
      const credit = progressionCredit(set, step.keyExerciseId)
      if (credit > 0 && (!best || credit > best.credit)) best = { set, credit }
    }
    if (best && best.set.clipKey !== first.clipKey && best.set.clipKey !== firstFree?.clipKey) {
      out.push({ stepId: step.id, kind: 'best', clipKey: best.set.clipKey!, value: best.credit, at: best.set.at })
    }
  }
  return out
}

export interface ProgressClip extends ClipMeta {
  skill?: SkillId
  set?: SetLog
  reason?: 'first hold' | 'starting reference' | 'first free hold' | 'best verified hold' | 'first rep set' | 'best reviewed reps' | 'timeline' | 'latest'
  /** A manual pin or unpin takes precedence even when this recording has historical significance. */
  autoPin?: true
  credited?: number
}

/** Only the device library says which saved recordings still exist. An imported log alone has no footage. */
export function progressClips(state: Pick<AppState, 'sessions'>, stored: ClipMeta[], decided: readonly string[] = []): ProgressClip[] {
  const footage = new Map(stored.map((clip) => [clip.key, clip]))
  const owners = new Map<string, { set: SetLog; skill?: SkillId; eligible: boolean }>()
  for (const session of state.sessions) for (const set of session.sets) {
    const key = set.clipKey ?? set.form?.clipKey
    if (key && footage.get(key)?.exerciseId === set.exerciseId) owners.set(key, {
      set, skill: skillOfExercise(set.exerciseId) ?? STEP_BY_ID[session.stepId]?.skill,
      eligible: session.workoutName !== 'Quick Log' && set.section !== 'warmup' && set.section !== 'cooldown' && !set.repaired?.length,
    })
  }
  const clips: ProgressClip[] = stored.map((meta) => {
    const owner = owners.get(meta.key)
    return { ...meta, at: owner?.set.at ?? meta.at, skill: owner?.skill ?? skillOfExercise(meta.exerciseId), set: owner?.set }
  }).sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
  const excluded = new Set(decided)
  const canAutoPin = (c: ProgressClip) => c.pinSource !== 'manual' && !excluded.has(c.key)
  const recorded = clips.filter((c) => owners.get(c.key)?.eligible && c.set && c.set.value > 0)
  // One first/best hold per step and one first/reviewed best per rep movement.
  // Only a small, spaced selection of intervening sessions is retained for each skill.
  const eligible = new Map(recorded.map((c) => [c.key, c]))
  const firstMovement = new Map<string, ProgressClip>()
  const firstAutomatic = new Map<string, ProgressClip>()
  for (const clip of recorded) {
    if (!firstMovement.has(clip.exerciseId)) firstMovement.set(clip.exerciseId, clip)
    if (canAutoPin(clip) && !firstAutomatic.has(clip.exerciseId)) firstAutomatic.set(clip.exerciseId, clip)
  }
  for (const mark of milestoneClips(state, eligible)) {
    const clip = eligible.get(mark.clipKey)!
    clip.reason = mark.kind === 'first' ? (firstMovement.get(clip.exerciseId) === clip ? 'first hold' : 'starting reference')
      : mark.kind === 'first-free' ? 'first free hold' : 'best verified hold'
    if (mark.kind === 'best') clip.credited = mark.value
  }
  const reps = new Map<string, ProgressClip[]>()
  const bySkill = new Map<SkillId, ProgressClip[]>()
  for (const clip of recorded) {
    if (clip.set?.kind === 'reps') {
      const group = reps.get(clip.exerciseId) ?? []
      group.push(clip)
      reps.set(clip.exerciseId, group)
    }
    if (clip.skill) {
      const group = bySkill.get(clip.skill) ?? []
      group.push(clip)
      bySkill.set(clip.skill, group)
    }
  }
  for (const group of reps.values()) {
    group[0].reason = 'first rep set'
    let best: ProgressClip | undefined
    let count = 0
    for (const clip of group) {
      const reviewed = verifiedReps(clip.set!)
      if (reviewed > count) { count = reviewed; best = clip }
    }
    if (best && best !== group[0]) { best.reason = 'best reviewed reps'; best.credited = count }
  }
  for (const group of bySkill.values()) {
    const latest = group[group.length - 1]
    latest.reason ??= 'latest'
    // Keep a usable comparison after a manual unpin, without calling a different clip the first or the best.
    for (const clip of group) {
      if (!clip.pinned && !canAutoPin(clip) && (clip.reason === 'first hold' || clip.reason === 'starting reference' || clip.reason === 'first rep set')) {
        const alternative = firstAutomatic.get(clip.exerciseId)
        if (alternative) alternative.reason ??= 'timeline'
      }
    }
    const available = group.filter(canAutoPin)
    const anchors = group.filter((c) => canAutoPin(c) ? c.reason : c.pinned)
    if (!anchors.length && available.length) {
      const reference = available[available.length - 1]
      reference.reason = 'timeline'
      anchors.push(reference)
    }
    // Fill at most three gaps, taking the clip furthest from its nearest retained reference.
    for (let i = 0; i < 3; i++) {
      let next: ProgressClip | undefined
      let gap = 14 * 86_400_000 - 1
      for (const clip of available) {
        if (clip.reason) continue
        const distance = Math.min(...anchors.map((anchor) => Math.abs(anchor.at - clip.at)))
        if (distance > gap) { next = clip; gap = distance }
      }
      if (!next) break
      next.reason = 'timeline'
      anchors.push(next)
    }
  }
  for (const clip of recorded) if (clip.reason && canAutoPin(clip)) clip.autoPin = true
  return clips.reverse()
}

/**
 * Which pins to add and remove so the milestones are kept.
 *
 * Only pins this made are ever removed — and only once their clip stops
 * being a milestone (a better hold replaced it), so it ages out like any other
 * clip. A pin the athlete set stays theirs whatever happens.
 */
export function planMilestonePins(
  wanted: string[],
  ours: string[],
  clips: Pick<ClipMeta, 'key' | 'pinned'>[],
  /** Clips the athlete pinned or unpinned by hand: never touched again. */
  decided: string[] = [],
): { pin: string[]; unpin: string[]; ours: string[] } {
  const byKey = new Map(clips.map((clip) => [clip.key, clip]))
  const want = new Set(wanted.filter((key) => byKey.has(key) && !decided.includes(key)))
  const pin = [...want].filter((key) => !byKey.get(key)!.pinned)
  const unpin = ours.filter((key) => !want.has(key) && !decided.includes(key) && byKey.get(key)?.pinned === true)
  const kept = new Set([...pin, ...[...want].filter((key) => ours.includes(key))])
  return { pin, unpin, ours: [...kept] }
}

let pending: Promise<unknown> = Promise.resolve()
function changePins<T>(fn: () => Promise<T>): Promise<T> {
  const next = pending.then(async () => typeof navigator !== 'undefined' && navigator.locks
    ? await navigator.locks.request('planchelab-clip-pins', fn) : await fn())
  pending = next.catch(() => undefined)
  return next
}

/** A deliberate choice has priority over automatic retention, including a sync already under way. */
export function chooseClipPin(key: string, pinned: boolean): Promise<boolean> {
  return changePins(async () => {
    const saved = await setPinned(key, pinned, 'manual')
    if (saved) notifyClipLibrary()
    return saved
  })
}

/** Resolve true when this call completes its requested expiry sweep. */
export function syncMilestonePins(
  state: Pick<AppState, 'sessions'>, sweepExpired = false, canRelease: () => boolean = () => true,
): Promise<boolean> {
  return changePins(() => maintainClipPins((clips) => planMilestonePins(
      progressClips(state, clips).filter((c) => c.autoPin).map((c) => c.key),
      clips.filter((c) => c.pinSource === 'auto' && c.pinned).map((c) => c.key),
      clips, clips.filter((c) => c.pinSource === 'manual').map((c) => c.key),
  ), sweepExpired, canRelease))
}

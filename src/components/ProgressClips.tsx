import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../lib/store'
import { CLIP_LIBRARY_CHANGED, CLIP_RETENTION_DAYS, listClips, type ClipMeta } from '../lib/clips'
import { chooseClipPin, progressClips, type ProgressClip } from '../lib/highlights'
import { EXERCISE_BY_ID } from '../data/exercises'
import { fmtDate, fmtHold, fmtTime } from '../lib/time'
import { ClipComparison } from './ClipComparison'
import { ClipPlayer } from './ClipPlayer'
import { ASSIST_LABEL } from './SetupRow'
import { surfaceLabel } from '../data/equipment'

const nameOf = (clip: ProgressClip) => EXERCISE_BY_ID[clip.exerciseId]?.name ?? clip.exerciseId
function clipLabel(c: ProgressClip) {
  const reps = c.set?.kind === 'reps' ? c.set.value : c.reps
  const dose = reps === undefined ? fmtHold(c.set?.value ?? c.seconds) : `${reps} ${reps === 1 ? 'rep' : 'reps'}`
  const set = c.set
  return [fmtDate(c.at), fmtTime(c.at), dose, set?.side, set?.surface && surfaceLabel(set.surface),
    set?.assist && ASSIST_LABEL[set.assist], set?.assistNote].filter(Boolean).join(' · ')
}
function reasonFor(c: ProgressClip) {
  if (c.pinned && !c.reason) return 'Pinned reference'
  switch (c.reason) {
    case 'first hold': return 'Earliest saved hold'
    case 'starting reference': return 'Starting hold reference'
    case 'first free hold': return 'First free hold you confirmed'
    case 'best verified hold': return `Best verified hold · ${fmtHold(c.credited!)}`
    case 'first rep set': return 'Earliest saved rep set'
    case 'best reviewed reps': return `Best reviewed set · ${c.credited} reps`
    case 'timeline': return 'Timeline reference'
    case 'latest': return 'Latest saved practice'
    default: return 'Saved recording'
  }
}

export function ProgressClips({ hideWhenEmpty = false }: { hideWhenEmpty?: boolean }) {
  const { state } = useStore()
  const [library, setLibrary] = useState<ClipMeta[] | null>(null)
  const [version, refresh] = useState(0)
  const [exercise, pickExercise] = useState('')
  const [pair, setPair] = useState<[string, string]>(['', ''])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const changed = () => refresh((n) => n + 1)
    window.addEventListener(CLIP_LIBRARY_CHANGED, changed)
    window.addEventListener('focus', changed)
    return () => { window.removeEventListener(CLIP_LIBRARY_CHANGED, changed); window.removeEventListener('focus', changed) }
  }, [])
  useEffect(() => {
    let current = true
    void listClips().then((rows) => { if (current) setLibrary(rows) })
    return () => { current = false }
  }, [state.sessions, version])
  const clips = useMemo(() => progressClips({ sessions: state.sessions }, library ?? []), [state.sessions, library])
  const groups = [...new Set(clips.map((c) => c.exerciseId))]
  const filter = groups.includes(exercise) || exercise === 'all' ? exercise : groups.find((id) => clips.filter((c) => c.exerciseId === id).length > 1) ?? groups[0]
  const choices = filter === 'all' ? clips : clips.filter((c) => c.exerciseId === filter)
  const right = choices.find((c) => c.key === pair[1]) ?? choices[0]
  const left = choices.find((c) => c.key === pair[0] && c.key !== right?.key) ?? [...choices].reverse().find((c) => c.key !== right?.key)
  const pin = async (c: ProgressClip) => {
    setBusy(c.key)
    setError('')
    try {
      if (!await chooseClipPin(c.key, !c.pinned)) setError('Could not update this clip. Try again.')
    } catch { setError('Could not update this clip. Try again.') }
    finally { setBusy(null) }
  }
  const selector = (side: 0 | 1, clip: ProgressClip, other?: ProgressClip) => <div className="min-w-0">
    <label className="block text-caption font-semibold text-ink2">{choices.length === 1 ? 'Recording' : side === 0 ? 'First clip' : 'Second clip'}
      <select className="mt-1 block min-h-11 w-full rounded-control border border-line bg-raised px-1.5 text-footnote font-normal text-ink"
        value={clip.key} onChange={(e) => {
          const next = e.target.value
          setPair(side === 0 ? [next, right.key] : [left?.key ?? '', next])
        }}>
        {choices.map((choice) => <option key={choice.key} value={choice.key} disabled={choice.key === other?.key}>
          {filter === 'all' ? nameOf(choice) + ' · ' : ''}{clipLabel(choice)}
        </option>)}
      </select>
    </label>
    <p className="mt-1 break-words text-caption text-ink3">{reasonFor(clip)}</p>
    <button type="button" disabled={!!busy} className="min-h-11 rounded-control text-footnote font-semibold text-accent-text"
      aria-label={`${clip.pinned ? 'Unpin' : 'Pin'} ${nameOf(clip)}, ${clipLabel(clip)}`} aria-pressed={!!clip.pinned}
      onClick={() => void pin(clip)}>{clip.pinned ? 'Unpin' : 'Pin clip'}</button>
  </div>
  if (hideWhenEmpty && !right) return null
  return <section id="skill-clips" className="mt-6 scroll-mt-5 rounded-card border border-line bg-surface p-4" aria-labelledby="clip-history-heading">
    <h3 id="clip-history-heading" className="font-display text-title3 font-semibold text-ink">Skill clips over time</h3>
    {library === null ? <p className="mt-2 text-footnote text-ink2" role="status">Loading recordings…</p> :
      !right ? <p className="mt-2 text-footnote text-ink2">Saved recordings appear here on this device. With two clips, you can replay and scrub them together.</p> : <>
        <p className="mt-1 text-footnote text-ink2">The app pins firsts, reviewed bests and a few recordings between them. After assisted practice, it also keeps your first confirmed free hold.
          Unpinned clips clear after {CLIP_RETENTION_DAYS} days or when a movement’s clip limit is reached.</p>
        <label className="mt-3 block text-footnote font-semibold text-ink2">Movement
          <select className="mt-1 block min-h-11 w-full rounded-control border border-line bg-raised px-2 text-body font-normal text-ink"
            value={filter} onChange={(e) => { pickExercise(e.target.value); setPair(['', '']); setError('') }}>
            {groups.map((id) => <option key={id} value={id}>{EXERCISE_BY_ID[id]?.name ?? id}</option>)}
            {groups.length > 1 && <option value="all">All movements</option>}
          </select>
        </label>
        {left ? <>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:gap-3">{selector(0, left, right)}{selector(1, right, left)}</div>
          <ClipComparison clips={[left, right]} labels={[`First clip of ${nameOf(left)}`, `Second clip of ${nameOf(right)}`]} />
        </> : <div className="mt-3">
          {selector(1, right)}
          <ClipPlayer clipKey={right.key} label={nameOf(right)} className="mx-auto aspect-video max-h-64 w-full rounded-control" />
          <p className="mt-2 text-caption text-ink3">A second recording lets you play two sets side by side.</p>
        </div>}
        {error && <p role="status" className="mt-2 text-footnote text-danger-text">{error}</p>}
      </>}
  </section>
}

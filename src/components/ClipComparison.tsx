import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { getClipBlob } from '../lib/clips'
import { clipAlignment, comparisonWindow, type ReplaySource } from '../lib/clipAlignment'
import { resolveDuration } from '../lib/poseForm'

type Pair = [ReplaySource, ReplaySource]
const action = 'min-h-11 rounded-control border border-line px-3 text-footnote font-semibold text-accent-text disabled:opacity-40'

function ReplayPane({ clip, label, video, onDuration, onStop, onBuffer, onEnded, onMissing }: {
  clip: ReplaySource; label: string; video: RefObject<HTMLVideoElement | null>; onDuration: (n: number) => void
  onStop: () => void; onBuffer: () => void; onEnded: () => void; onMissing: (missing: boolean) => void
}) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true
    let owned = ''
    setError('')
    setUrl('')
    onDuration(0)
    onMissing(false)
    void getClipBlob(clip.key).then((blob) => {
      if (!alive) return
      if (!blob?.size) { setError('Recording unavailable on this device.'); onMissing(true); return }
      owned = URL.createObjectURL(blob)
      setUrl(owned)
    }).catch(() => { if (alive) { setError('Could not open this recording.'); onMissing(true) } })
    return () => { alive = false; if (owned) URL.revokeObjectURL(owned) }
  }, [clip.key, attempt, onDuration, onMissing])
  return <div className="min-w-0">
    <div className="relative grid aspect-[3/4] max-h-[38vh] place-items-center overflow-hidden rounded-control bg-black text-center text-caption text-white">
      {error ? <div className="p-2" role="status">{error}<br /><button type="button" className="mt-1 min-h-11 underline"
        aria-label={`Retry ${label}`} onClick={() => setAttempt((n) => n + 1)}>Retry</button></div> : url ? <video ref={video} src={url} aria-label={label} playsInline muted
        preload="auto" className="h-full w-full object-contain" onLoadedMetadata={async (event) => {
          const element = event.currentTarget
          const duration = await resolveDuration(element)
          if (element !== video.current) return
          if (duration) onDuration(duration)
          else { setError('Could not read the recording length.'); onMissing(true); onStop() }
        }} onError={() => { setError('This recording could not play.'); onDuration(0); onMissing(true); onStop() }}
        onWaiting={onBuffer} onEnded={onEnded} /> : <span role="status">Loading clip…</span>}
    </div>
    <p className="mt-1 text-caption text-ink3">{clipAlignment(clip, Infinity).label}</p>
  </div>
}

/** Each pair owns its two URLs, media elements, and shared playback clock. */
export function ClipComparison({ clips, labels }: { clips: Pair; labels: [string, string] }) {
  return <SyncedPair key={JSON.stringify(clips.map((c) => [c.key, c.set?.timing, c.set?.recordingOffsetSec, c.set?.value]))}
    clips={clips} labels={labels} />
}

function SyncedPair({ clips, labels }: { clips: Pair; labels: [string, string] }) {
  const left = useRef<HTMLVideoElement>(null)
  const right = useRef<HTMLVideoElement>(null)
  const [durationL, reportLeft] = useState(0)
  const [durationR, reportRight] = useState(0)
  const [missingL, setMissingL] = useState(false)
  const [missingR, setMissingR] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [message, setMessage] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [offsets, setOffsets] = useState<[number | undefined, number | undefined]>([undefined, undefined])
  const aligned: Pair = [{ ...clips[0], startOverride: offsets[0] }, { ...clips[1], startOverride: offsets[1] }]
  const token = useRef(0)
  const playingRef = useRef(false)
  const waitingToPlay = useRef(false)
  const a = clipAlignment(aligned[0], durationL), b = clipAlignment(aligned[1], durationR)
  const { from, to } = comparisonWindow(a, b)
  const ready = durationL > 0 && durationR > 0
  const usable = ready && to > from + 0.04
  useEffect(() => {
    if (left.current) left.current.controls = missingR || (ready && !usable)
    if (right.current) right.current.controls = missingL || (ready && !usable)
  }, [missingL, missingR, ready, usable, durationL, durationR])
  const seek = useCallback((n: number) => {
    if (!left.current || !right.current || !usable) return
    const t = Math.min(to, Math.max(from, n))
    left.current.currentTime = Math.max(0, a.origin + t)
    right.current.currentTime = Math.max(0, b.origin + t)
    setElapsed(t)
  }, [a.origin, b.origin, from, to, usable])
  const stop = useCallback(() => {
    ++token.current
    playingRef.current = false
    waitingToPlay.current = false
    left.current?.pause()
    right.current?.pause()
    setPlaying(false)
  }, [])
  // Put both playheads at their shared start before the enabled controls appear on screen.
  useLayoutEffect(() => {
    if (!usable) return
    left.current?.pause()
    right.current?.pause()
    seek(from)
  }, [usable, from, seek])
  useEffect(() => {
    const pauseHidden = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', pauseHidden)
    const l = left.current, r = right.current
    return () => { ++token.current; l?.pause(); r?.pause(); document.removeEventListener('visibilitychange', pauseHidden) }
  }, [stop, usable])
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = () => {
      if (!playingRef.current || !left.current || !right.current) return
      const t = left.current.currentTime - a.origin
      if (t >= to - 0.035) { stop(); seek(to); return }
      if (!right.current.seeking && Math.abs((right.current.currentTime - b.origin) - t) > 0.12)
        right.current.currentTime = Math.max(0, t + b.origin)
      setElapsed(Math.max(from, Math.floor(t * 10) / 10))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, a.origin, b.origin, from, to, seek, stop])
  const interrupted = () => {
    if (playingRef.current && !waitingToPlay.current && !left.current?.seeking && !right.current?.seeking) {
      stop()
      setMessage('Playback paused while a clip buffers. Play both to continue.')
    }
  }
  const ended = () => { stop(); seek(to) }
  const play = async () => {
    if (!usable || !left.current || !right.current) return
    setMessage('')
    if (playing) { stop(); return }
    if (elapsed >= to - 0.04) seek(from)
    const run = ++token.current
    playingRef.current = true
    waitingToPlay.current = true
    setPlaying(true)
    try { await Promise.all([left.current.play(), right.current.play()]); if (run === token.current) waitingToPlay.current = false }
    catch { if (run === token.current) { stop(); setMessage('Could not play both clips. Try again or scrub the comparison.') } }
  }
  return <div>
    <div className="grid grid-cols-2 gap-2 sm:gap-3">
      <ReplayPane clip={aligned[0]} video={left} label={labels[0]} onDuration={reportLeft} onMissing={setMissingL} onStop={stop} onBuffer={interrupted} onEnded={ended} />
      <ReplayPane clip={aligned[1]} video={right} label={labels[1]} onDuration={reportRight} onMissing={setMissingR} onStop={stop} onBuffer={interrupted} onEnded={ended} />
    </div>
    <div className="mt-3 flex items-center justify-between gap-2">
      <button type="button" className={action} disabled={!usable} onClick={() => void play()}>{playing ? 'Pause both' : 'Play both'}</button>
      {usable && <span className="tnum text-footnote text-ink2">{elapsed.toFixed(1)} / {to.toFixed(1)}s</span>}
    </div>
    <label className="block text-footnote text-ink2">Scrub both clips
      <input type="range" className="block min-h-11 w-full accent-accent" min={usable ? from : 0} max={usable ? to : 1} step="0.01"
        value={usable ? Math.min(to, Math.max(from, elapsed)) : 0} disabled={!usable}
        onChange={(e) => { stop(); setMessage(''); seek(Number(e.currentTarget.value)) }} />
    </label>
    {usable && from > 0 && <p className="text-caption text-ink3">Both recordings cover the hold from {from.toFixed(1)}s onward.</p>}
    {ready && !usable && <p className="text-footnote text-ink2" role="status">These recordings have no overlapping time. Adjust the start points or choose another clip.</p>}
    {message && <p className="text-footnote text-ink2" role="status">{message}</p>}
    {ready && <details className="mt-1 text-footnote text-ink2" onToggle={(event) => { if (event.currentTarget.open) stop() }}>
      <summary className="min-h-11 cursor-pointer py-3 font-semibold text-accent-text">Adjust start points</summary>
      <p>Find the first frame in position or the start of the first rep. These marks apply to this replay.</p>
      <div className="grid grid-cols-2 gap-3">
        {([0, 1] as const).map((i) => {
          const duration = i ? durationR : durationL
          const start = Math.min(duration, Math.max(0, i ? b.origin : a.origin))
          return <label key={i} className="mt-2 min-w-0 text-caption">{i ? 'Second' : 'First'} start · {start.toFixed(2)}s
            <input type="range" className="block min-h-11 w-full" aria-label={i ? 'Second clip start' : 'First clip start'}
              min={0} max={Math.max(0, duration - 0.05)} value={start} step="0.01" onChange={(e) => {
                stop()
                const value = Number(e.currentTarget.value)
                setOffsets((prev) => i ? [prev[0], value] : [value, prev[1]])
              }} />
          </label>
        })}
      </div>
      {offsets.some((n) => n !== undefined) && <button type="button" className={action}
        onClick={() => { stop(); setOffsets([undefined, undefined]) }}>Restore recorded starts</button>}
    </details>}
  </div>
}

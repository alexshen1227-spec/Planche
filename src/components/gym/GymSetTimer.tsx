import { useEffect, useRef, useState } from 'react'
import { primeSignal, signalTone } from '../../lib/audio'
import { Button, RingTimer, Sheet } from '../ds'

/** This countdown only fills the row. Logging still goes through the player's effort and load checks. */
export function GymSetTimer({ title, seconds, bothSides, onClose, onUse }: {
  title: string; seconds: number; bothSides: boolean; onClose: () => void; onUse: (value: number) => void
}) {
  const [results, setResults] = useState<number[]>([])
  const [start, setStart] = useState<number>()
  const [now, setNow] = useState(() => Date.now())
  const sounded = useRef(false)
  const sides = bothSides ? 2 : 1
  const finished = results.length === sides
  const elapsed = start === undefined ? 0 : (now - start) / 1000
  const left = Math.max(0, Math.ceil((elapsed < 0 ? 0 : seconds) - elapsed))

  useEffect(() => {
    if (start === undefined) return
    const tick = () => {
      const at = Date.now()
      setNow(at)
      if (at >= start + seconds * 1000) {
        window.clearInterval(id)
        signalTone()
        setResults((old) => [...old, seconds])
        setStart(undefined)
      } else if (!sounded.current && at >= start) {
        sounded.current = true
        signalTone()
      }
    }
    const id = window.setInterval(tick, 100)
    return () => window.clearInterval(id)
  }, [start, seconds])

  function begin() {
    primeSignal()
    const at = Date.now()
    sounded.current = false
    setNow(at)
    setStart(at + 3000)
  }
  function stop() {
    if (start === undefined) return
    const held = Math.min(seconds, Math.floor((Date.now() - start) / 1000))
    if (held > 0) setResults((old) => [...old, held])
    setStart(undefined)
  }
  const recorded = Math.min(...results)
  return <Sheet open label="Set timer" onClose={onClose}>
    <div className="space-y-4 text-center">
      <h2 className="px-8 font-display text-title3 font-bold">{title}</h2>
      <p className="text-footnote text-ink2" role="status">
        {finished ? results.map((n) => n + 's').join(' · ') :
          start === undefined ? (results.length ? 'Switch sides when ready.' : 'Get into position during the 3-second countdown.') :
            elapsed < 0 ? 'Get ready' : bothSides ? 'Side ' + (results.length + 1) : 'Time remaining'}
      </p>
      <div className="flex justify-center">
        <RingTimer left={finished ? 0 : left} total={elapsed < 0 ? 3 : seconds} size={148}
          label={finished ? recorded + ' seconds' : left + ' seconds left'}>
          <span className="tnum text-3xl font-semibold">{finished ? recorded : left}s</span>
        </RingTimer>
      </div>
      {finished ? <>
        <p className="text-footnote text-ink2">{bothSides && 'Use the shorter time for both sides. '}Check the set in the player to log it.</p>
        <Button full size="lg" onClick={() => onUse(recorded)}>Use {recorded}s</Button>
        <Button full variant="ghost" onClick={() => setResults([])}>Try again</Button>
      </> : start === undefined ?
        <Button full size="lg" onClick={begin}>{bothSides ? 'Start side ' + (results.length + 1) : 'Start timer'}</Button>
        : <Button full size="lg" variant="secondary" onClick={stop}>{elapsed < 1 ? 'Cancel countdown' : 'Stop early'}</Button>}
    </div>
  </Sheet>
}

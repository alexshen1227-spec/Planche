import type { SetLog } from '../types'

export interface ReplaySource { key: string; set?: SetLog; reps?: number; startOverride?: number }

/** Clip-time of zero elapsed hold seconds. A late recording begins partway through the hold. */
export function clipAlignment(clip: ReplaySource, duration: number) {
  // An adjusted start moves the shared clock. A recorded finish still marks
  // the last frame of the hold, even when the camera kept rolling afterward.
  const window = (origin: number, end: number, label: string) => ({
    origin: clip.startOverride ?? origin, end: Math.min(duration, end),
    label: clip.startOverride === undefined ? label : 'Start set for this replay',
  })
  const set = clip.set
  const timing = set?.timing
  const marked = set?.kind === 'hold' && timing?.method === 'video' && Number.isFinite(timing.videoStartSec) &&
    Number.isFinite(timing.videoEndSec) && timing.videoStartSec! >= 0 && timing.videoEndSec! > timing.videoStartSec!
  if (marked) return window(timing!.videoStartSec!, timing!.videoEndSec!, 'Marked hold start')
  if (set?.kind === 'hold' && (set.timing?.method === 'stopwatch' || set.recordingOffsetSec !== undefined)) {
    const late = Math.max(0, set.recordingOffsetSec ?? 0)
    return window(-late, Math.max(0, set.value - late), late ? 'Recording started late' : 'Hold timer start')
  }
  return window(0, duration, set?.kind === 'reps' || clip.reps !== undefined ? 'Start of rep recording' : 'Recording start')
}

export function comparisonWindow(left: ReturnType<typeof clipAlignment>, right: ReturnType<typeof clipAlignment>) {
  return { from: Math.max(0, -left.origin, -right.origin), to: Math.min(left.end - left.origin, right.end - right.origin) }
}

import type { SetLog } from '../types'

export interface ReplaySource { key: string; set?: SetLog; reps?: number; startOverride?: number }

/** Clip-time of zero elapsed hold seconds. A late recording begins partway through the hold. */
export function clipAlignment(clip: ReplaySource, duration: number) {
  if (clip.startOverride !== undefined) return { origin: clip.startOverride, end: duration, label: 'Start set for this replay' }
  const set = clip.set
  const timing = set?.timing
  const marked = set?.kind === 'hold' && timing?.method === 'video' && Number.isFinite(timing.videoStartSec) &&
    Number.isFinite(timing.videoEndSec) && timing.videoStartSec! >= 0 && timing.videoEndSec! > timing.videoStartSec!
  if (marked) return { origin: timing!.videoStartSec!, end: Math.min(duration, timing!.videoEndSec!), label: 'Marked hold start' }
  if (set?.kind === 'hold' && (set.timing?.method === 'stopwatch' || set.recordingOffsetSec !== undefined)) {
    const late = Math.max(0, set.recordingOffsetSec ?? 0)
    return { origin: -late, end: Math.min(duration, Math.max(0, set.value - late)), label: late ? 'Recording started late' : 'Hold timer start' }
  }
  return { origin: 0, end: duration, label: set?.kind === 'reps' || clip.reps !== undefined ? 'Start of rep recording' : 'Recording start' }
}

export function comparisonWindow(left: ReturnType<typeof clipAlignment>, right: ReturnType<typeof clipAlignment>) {
  return { from: Math.max(0, -left.origin, -right.origin), to: Math.min(left.end - left.origin, right.end - right.origin) }
}

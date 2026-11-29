// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AutoForm, SetLog, Workout } from '../types'
import type { SessionDraft } from '../lib/draft'
import { makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { StoreProvider } from '../lib/store'
import { mergeModelReading } from '../components/FormCheckRow'
import { SessionPlayer } from './SessionPlayer'

// An athlete held a 22s tuck at a 20s bar, filmed, and saved the session without answering for it: the camera's pick
// looked like an answer, and the note beside Save listed every rule instead of the one thing missing. The summary
// now says that one thing, until the hold is answered.

vi.mock('../lib/audio', () => ({
  sfx: new Proxy({}, { get: () => () => {} }),
  installAudioUnlock: () => {},
  configureAudio: () => {},
  speak: () => {},
  buzz: () => {},
  signalTone: () => {},
}))
vi.mock('../lib/confetti', () => ({ confetti: () => {} }))
vi.mock('../lib/clips', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/clips')>()),
  getClipBlob: async () => new Blob(['clip'], { type: 'video/webm' }),
}))

const T0 = new Date(2026, 10, 28, 17, 0, 0).getTime()

const workout: Workout = {
  id: 'tuck-day', name: 'Tuck day', focus: 'Key hold', minutes: 20, kind: 'template',
  blocks: [{ exerciseId: 'tuck-planche', sets: 1, target: { kind: 'hold', sec: 20 }, restSec: 120, section: 'main' }],
}

function finished(): SessionDraft {
  const auto: AutoForm = { issues: [], heldIssues: [], confidence: 0.9, score: 95, cleanSeconds: 22, cleanRatio: 1, coverage: 1, analysedSec: 22, analysedFromSec: 0 }
  const hold: SetLog = {
    exerciseId: 'tuck-planche', kind: 'hold', value: 22, target: 20, section: 'main', at: T0 + 60_000,
    timing: { method: 'stopwatch', allowanceSec: 5, allowance: 'walk-back' }, raw: 27, clipKey: 'clip-1',
    form: mergeModelReading(undefined, { auto, suggestedRating: 'clean', suggestedIssues: [] }),
  }
  return {
    v: 2, sessionId: 'tuck-session', savedAt: T0 + 120_000, workout, startedAt: T0, blockIndex: 0, setIndex: 1,
    logs: [hold], wasHolding: false, holdElapsed: 0, restEndsAt: null, phase: 'summary', endedAt: T0 + 120_000,
  }
}

const NOTE = /^Your 22(\.0)?s tuck planche reached the bar, but it has no answer yet\./

beforeEach(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  URL.createObjectURL = vi.fn(() => 'blob:clip-1')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(Date, 'now').mockImplementation(() => T0 + 180_000)
  localStorage.clear()
  localStorage.setItem('planchelab.v1', JSON.stringify(makeAthlete({ skills: ['planche'] })))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('says beside Save that a filmed hold at the bar has no answer yet, until it has one', async () => {
  render(<StoreProvider><SessionPlayer workout={workout} resumeFrom={finished()} onExit={vi.fn()} /></StoreProvider>)
  const summary = screen.getByRole('dialog', { name: /Tuck day training session/ })
  expect(within(summary).getByText(NOTE)).toBeTruthy()

  act(() => { fireEvent.click(within(summary).getByRole('button', { name: 'Clean' })) })
  // Answered: what is still missing is the confirmation the row now asks for, not an answer.
  expect(within(summary).queryByText(NOTE)).toBeNull()
  const feet = await within(summary).findByRole('button', { name: 'Feet stayed off the floor' })
  act(() => { fireEvent.click(feet) })
  expect(within(summary).queryByText(/reached the bar, but it has no answer yet/)).toBeNull()
  expect(within(summary).queryByText(/^This unlock-level hold will still save as a PR/)).toBeNull()
}, 60_000)
